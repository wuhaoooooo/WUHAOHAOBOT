import { Redis } from '@upstash/redis';
import { Client } from '@upstash/qstash';

// ============================================================
// 环境与客户端初始化
// ============================================================
const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID;
const BASE_URL = process.env.BASE_URL || 'https://project-xorn6.vercel.app';
const TELEGRAM_SECRET = process.env.TELEGRAM_SECRET; // 可选

// ============================================================
// 参数配置
// ============================================================
const QUIET_MS = 4000;           // 静默期：多久没新消息认为相册收齐
const FIRST_DELAY = 12;          // 首次 QStash 延迟（秒），覆盖 10 张图到达间隔
const RETRY_DELAY = 4;           // 重排延迟（秒）
const MAX_WAIT_MS = 30000;       // 硬上限：最多等 30 秒
const KEY_TTL = 180;             // Redis key 存活时间（秒）
const MIN_SEND_INTERVAL_MS = 5000; // 目标群相邻两次发送最小间隔（5秒）
const THROTTLE_KEY = 'tg_target_last_send_at';

// Vercel Hobby 计划最长 300 秒，显式声明更保险
export const config = {
  maxDuration: 300,
};

// ============================================================
// Telegram API 封装（含 429 退避重试）
// ============================================================
async function tg(method, payload, retries = 3) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));

  if (!data.ok && data.error_code === 429 && retries > 0) {
    const waitMs = (data.parameters?.retry_after || 2) * 1000;
    console.warn(`[TG ${method}] 429, retry after ${waitMs}ms`);
    await new Promise((r) => setTimeout(r, waitMs));
    return tg(method, payload, retries - 1);
  }

  if (!data.ok) {
    console.error(`[TG ${method}] failed:`, data);
  }
  return data;
}

// ============================================================
// 目标群发送节流：保证相邻两次发送至少间隔 5 秒
// 用 Redis nx 抢锁 + 轮询，防止并发任务同时通过
// ============================================================
async function throttleTargetGroup() {
  while (true) {
    const now = Date.now();
    const lastStr = await redis.get(THROTTLE_KEY);
    const last = lastStr ? Number(lastStr) : 0;
    const wait = MIN_SEND_INTERVAL_MS - (now - last);

    if (wait <= 0) {
      // 抢锁：只有把时间写进去的那个人能通过
      const ok = await redis.set(THROTTLE_KEY, String(now), {
        nx: true,
        ex: 60,
      });
      if (ok) return; // 抢到发送权
      // 没抢到，说明别人刚写，稍等重试
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }

    // 还没到间隔，等够剩余时间（分段 sleep，避免长时间阻塞）
    await new Promise((r) => setTimeout(r, Math.min(wait, 500)));
  }
}

// ============================================================
// 主处理入口
// ============================================================
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  // ============================================================
  // 1. QStash 回调分支（必须放最前）
  // ============================================================
  if (req.query?.finalize === '1') {
    try {
      const { mediaGroupId, chatId, firstSeenAt } = req.body || {};
      if (!mediaGroupId || !chatId) {
        return res.status(200).json({ ok: true });
      }

      const listKey = `media_group:${mediaGroupId}`;
      const lastAtKey = `media_group_last:${mediaGroupId}`;
      const doneKey = `media_group_done:${mediaGroupId}`;
      const firstKey = `media_group_first:${mediaGroupId}`;
      const retryKey = `media_group_retried:${mediaGroupId}`;

      // 幂等：已处理过直接退出
      const done = await redis.get(doneKey);
      if (done) {
        return res.status(200).json({ ok: true });
      }

      const now = Date.now();

      // 首次触发时间
      let firstTs = Number(firstSeenAt) || 0;
      if (!firstTs) {
        const cachedFirst = await redis.get(firstKey);
        firstTs = cachedFirst ? Number(cachedFirst) : now;
        await redis.set(firstKey, String(firstTs), { ex: KEY_TTL });
      }

      // 最后一条消息到达时间
      const lastAtStr = await redis.get(lastAtKey);
      const lastAt = lastAtStr ? Number(lastAtStr) : 0;
      const sinceLast = now - lastAt;
      const totalWaited = now - firstTs;

      // 静默期未满 → 允许重排一次（节省 QStash 额度）
      if (sinceLast < QUIET_MS && totalWaited < MAX_WAIT_MS) {
        const canRetry = await redis.set(retryKey, '1', {
          nx: true,
          ex: KEY_TTL,
        });
        if (canRetry) {
          await qstash.publishJSON({
            url: `${BASE_URL}/api/webhook?finalize=1`,
            body: { mediaGroupId, chatId, firstSeenAt: firstTs },
            delay: RETRY_DELAY,
            deduplicationId: `mg_retry_once_${mediaGroupId}`,
          });
          return res.status(200).json({ ok: true, waiting: true });
        }
        // 已经重排过一次，不再重排，直接处理现有内容
      }

      // 静默期已过 或 达到硬上限 或 已重排过 → 真正处理
      const lock = await redis.set(doneKey, '1', { nx: true, ex: KEY_TTL });
      if (!lock) {
        return res.status(200).json({ ok: true });
      }

      const messageIds = await redis.lrange(listKey, 0, -1);

      if (messageIds && messageIds.length > 0) {
        const ids = Array.from(
          new Set(messageIds.map((id) => parseInt(id, 10)).filter(Boolean))
        ).sort((a, b) => a - b);

        // ===== 发送前节流，保证目标群相邻发送间隔 ≥ 5 秒 =====
        await throttleTargetGroup();

        const result = await tg('copyMessages', {
          chat_id: TARGET_GROUP_ID,
          from_chat_id: chatId,
          message_ids: ids,
        });

        if (result.ok) {
          await tg('sendMessage', {
            chat_id: chatId,
            text: `✅ 已干净转发 ${ids.length} 条消息到私有群`,
          });
        } else {
          await tg('sendMessage', {
            chat_id: chatId,
            text: `⚠️ 转发失败：${result.description || '未知错误'}`,
          });
        }
      }

      // 清理（doneKey 保留到 TTL 过期，作为幂等标记）
      await redis.del(listKey);
      await redis.del(lastAtKey);
      await redis.del(firstKey);
      await redis.del(retryKey);
      await redis.del(`replied:${mediaGroupId}`);
    } catch (e) {
      console.error('[finalize] error:', e);
    }
    return res.status(200).json({ ok: true });
  }

  // ============================================================
  // 2. 普通 Telegram Webhook 分支
  // ============================================================
  const update = req.body;
  const message = update?.message;

  if (!message) {
    return res.status(200).json({ ok: true });
  }

  // 可选：校验 Telegram secret token
  if (TELEGRAM_SECRET) {
    const token = req.headers['x-telegram-bot-api-secret-token'];
    if (token !== TELEGRAM_SECRET) {
      console.warn('[webhook] invalid secret token');
      return res.status(401).json({ ok: false });
    }
  }

  const isForward =
    message.forward_origin ||
    message.forward_from ||
    message.forward_from_chat ||
    message.forward_date;

  if (!isForward) {
    await tg('sendMessage', {
      chat_id: message.chat.id,
      text: '请直接把喜欢的消息转发给我，我会去掉转发标识后发到你的私有群。',
    });
    return res.status(200).json({ ok: true });
  }

  try {
    const mediaGroupId = message.media_group_id;

    if (mediaGroupId) {
      // ============================================================
      // 相册处理
      // ============================================================
      const listKey = `media_group:${mediaGroupId}`;
      const lastAtKey = `media_group_last:${mediaGroupId}`;
      const firstKey = `media_group_first:${mediaGroupId}`;
      const repliedKey = `replied:${mediaGroupId}`;
      const scheduledKey = `media_group_scheduled:${mediaGroupId}`;

      // 写入 message_id 并刷新 TTL
      await redis.rpush(listKey, message.message_id.toString());
      await redis.expire(listKey, KEY_TTL);

      // 刷新最后一条消息到达时间
      const now = Date.now();
      await redis.set(lastAtKey, String(now), { ex: KEY_TTL });

      // 记录首次到达时间
      const firstOk = await redis.set(firstKey, String(now), {
        nx: true,
        ex: KEY_TTL,
      });
      const firstTs = firstOk
        ? now
        : Number((await redis.get(firstKey)) || now);

      // 只回复一次"已收到"
      const alreadyReplied = await redis.get(repliedKey);
      if (!alreadyReplied) {
        const ok = await redis.set(repliedKey, '1', {
          nx: true,
          ex: KEY_TTL,
        });
        if (ok) {
          await tg('sendMessage', {
            chat_id: message.chat.id,
            text: '✅ 已收到相册，正在处理...',
          });
        }
      }

      // ===== 关键：整个相册只发布 1 次 QStash 任务 =====
      const alreadyScheduled = await redis.set(scheduledKey, '1', {
        nx: true,
        ex: KEY_TTL,
      });
      if (alreadyScheduled) {
        await qstash.publishJSON({
          url: `${BASE_URL}/api/webhook?finalize=1`,
          body: { mediaGroupId, chatId: message.chat.id, firstSeenAt: firstTs },
          delay: FIRST_DELAY, // 12 秒，足够覆盖 10 张图
          deduplicationId: `mg_once_${mediaGroupId}`,
        });
      }
    } else {
      // ============================================================
      // 单条消息处理
      // ============================================================
      await throttleTargetGroup(); // 同样受节流保护

      const result = await tg('copyMessage', {
        chat_id: TARGET_GROUP_ID,
        from_chat_id: message.chat.id,
        message_id: message.message_id,
      });

      if (result.ok) {
        await tg('sendMessage', {
          chat_id: message.chat.id,
          text: '✅ 已干净转发到私有群',
        });
      } else {
        await tg('sendMessage', {
          chat_id: message.chat.id,
          text: `⚠️ 转发失败：${result.description || '未知错误'}`,
        });
      }
    }
  } catch (err) {
    console.error('[webhook] error:', err);
  }

  return res.status(200).json({ ok: true });
}

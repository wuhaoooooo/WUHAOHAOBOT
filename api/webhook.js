import { Redis } from '@upstash/redis';
import { Client } from '@upstash/qstash';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID;
const BASE_URL = process.env.BASE_URL || 'https://project-xorn6.vercel.app';
const TELEGRAM_SECRET = process.env.TELEGRAM_SECRET; // 可选

// ===== 防抖参数 =====
const QUIET_MS = 4000;      // 静默期：多久没新消息就认为相册收齐了
const FIRST_DELAY = 4;      // 首次调度延迟（秒）
const RETRY_DELAY = 3;      // 每次重新调度延迟（秒）
const MAX_WAIT_MS = 20000;  // 硬上限：最多等 20 秒，防止无限重排
const KEY_TTL = 120;        // Redis key 存活时间

async function tg(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!data.ok) {
    console.error(`[TG ${method}] failed:`, data);
  }
  return data;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  // ============================================================
  // 1. QStash 回调分支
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

      // 已处理过就直接退出（幂等）
      const done = await redis.get(doneKey);
      if (done) {
        return res.status(200).json({ ok: true });
      }

      const now = Date.now();

      // 记录首次触发时间（如果调用方没传或 Redis 里没有）
      let firstTs = Number(firstSeenAt) || 0;
      if (!firstTs) {
        const cachedFirst = await redis.get(firstKey);
        firstTs = cachedFirst ? Number(cachedFirst) : now;
        await redis.set(firstKey, String(firstTs), { ex: KEY_TTL });
      }

      // 读取最后一条消息的写入时间
      const lastAtStr = await redis.get(lastAtKey);
      const lastAt = lastAtStr ? Number(lastAtStr) : 0;
      const sinceLast = now - lastAt;
      const totalWaited = now - firstTs;

      // 两种情况需要继续等：
      //   a) 静默期未满：还有可能来新图
      //   b) 尚未达到硬上限，可以再多等一会
      if (sinceLast < QUIET_MS && totalWaited < MAX_WAIT_MS) {
        // 重新排一个任务，继续等
        await qstash.publishJSON({
          url: `${BASE_URL}/api/webhook?finalize=1`,
          body: { mediaGroupId, chatId, firstSeenAt: firstTs },
          delay: RETRY_DELAY,
          deduplicationId: `mg_retry_${mediaGroupId}_${now}`, // 每次重排用唯一 id，避免被去重
        });
        return res.status(200).json({ ok: true, waiting: true });
      }

      // 静默期已过 或 达到硬上限 → 真正处理
      // 用 setnx 抢锁，防止并发重复发送
      const lock = await redis.set(doneKey, '1', { nx: true, ex: KEY_TTL });
      if (!lock) {
        return res.status(200).json({ ok: true });
      }

      const messageIds = await redis.lrange(listKey, 0, -1);

      if (messageIds && messageIds.length > 0) {
        const ids = Array.from(
          new Set(messageIds.map((id) => parseInt(id, 10)).filter(Boolean))
        ).sort((a, b) => a - b); // 去重 + 递增排序，防止 copyMessages 400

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

      // 清理
      await redis.del(listKey);
      await redis.del(lastAtKey);
      await redis.del(firstKey);
      await redis.del(`replied:${mediaGroupId}`);
      // doneKey 保留到 TTL 过期即可，作为幂等标记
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
      // ---------- 相册 ----------
      const listKey = `media_group:${mediaGroupId}`;
      const lastAtKey = `media_group_last:${mediaGroupId}`;
      const firstKey = `media_group_first:${mediaGroupId}`;
      const repliedKey = `replied:${mediaGroupId}`;

      // 写入 message_id 并刷新过期时间
      await redis.rpush(listKey, message.message_id.toString());
      await redis.expire(listKey, KEY_TTL);

      // 记录"最后一条消息到达时间"（防抖核心）
      const now = Date.now();
      await redis.set(lastAtKey, String(now), { ex: KEY_TTL });

      // 记录首次到达时间（用于计算总等待上限）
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
        const ok = await redis.set(repliedKey, '1', { nx: true, ex: KEY_TTL });
        if (ok) {
          await tg('sendMessage', {
            chat_id: message.chat.id,
            text: '✅ 已收到相册，正在处理...',
          });
        }
      }

      // 每次有新消息都排一个新任务。
      // 注意：不依赖 deduplicationId 去重（去重会妨碍"延长等待"的语义），
      // 而靠 doneKey 的 setnx 保证最终只发送一次。
      // 用时间戳做 deduplicationId，保证每次都是新任务。
      await qstash.publishJSON({
        url: `${BASE_URL}/api/webhook?finalize=1`,
        body: { mediaGroupId, chatId: message.chat.id, firstSeenAt: firstTs },
        delay: FIRST_DELAY,
        deduplicationId: `mg_${mediaGroupId}_${now}`,
      });
    } else {
      // ---------- 单条消息 ----------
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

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
const TELEGRAM_SECRET = process.env.TELEGRAM_SECRET; // 可选，建议设置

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
  // 1. QStash 回调分支（必须放在最前面，且不依赖 update.message）
  // ============================================================
  if (req.query?.finalize === '1') {
    try {
      // 校验 QStash 签名（如果配置了 QSTASH_CURRENT_SIGNING_KEY）
      // 生产环境建议启用，见文末说明
      const { mediaGroupId, chatId } = req.body || {};
      if (!mediaGroupId || !chatId) {
        return res.status(200).json({ ok: true });
      }

      const key = `media_group:${mediaGroupId}`;

      // 加锁：防止多个并发的 QStash 任务重复发送
      const lock = await redis.set(`finalized:${mediaGroupId}`, '1', {
        nx: true,
        ex: 120,
      });
      if (!lock) {
        // 已经被处理过了，直接退出
        return res.status(200).json({ ok: true });
      }

      // 给一点时间让最后一批消息写入 Redis（防抖兜底）
      await new Promise((r) => setTimeout(r, 300));

      const messageIds = await redis.lrange(key, 0, -1);

      if (messageIds && messageIds.length > 0) {
        // Telegram copyMessages 每次最多 100 条，够用
        const ids = messageIds.map((id) => parseInt(id, 10)).filter(Boolean);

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
      await redis.del(key);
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

  // 是否是一条"转发来的"消息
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
      const key = `media_group:${mediaGroupId}`;
      await redis.rpush(key, message.message_id.toString());
      await redis.expire(key, 120); // 延长 TTL，避免抖动丢数据

      // 只回复一次
      const repliedKey = `replied:${mediaGroupId}`;
      const alreadyReplied = await redis.get(repliedKey);
      if (!alreadyReplied) {
        const ok = await redis.set(repliedKey, '1', { nx: true, ex: 120 });
        if (ok) {
          await tg('sendMessage', {
            chat_id: message.chat.id,
            text: '✅ 已收到相册，正在处理...',
          });
        }
      }

      // 关键：每个 mediaGroup 只发一次 QStash 任务，避免竞争
      // 使用 deduplicationId 让 QStash 在窗口期内去重
      await qstash.publishJSON({
        url: `${BASE_URL}/api/webhook?finalize=1`,
        body: {
          mediaGroupId,
          chatId: message.chat.id,
        },
        delay: 3,
        // 关键：相同 mediaGroupId 的多次 publish 只保留一个任务
        deduplicationId: `mg_${mediaGroupId}`,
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

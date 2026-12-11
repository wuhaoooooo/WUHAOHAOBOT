import { Redis } from '@upstash/redis';
import { Client } from '@upstash/qstash';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  const update = req.body;
  const message = update.message;

  if (!message) {
    return res.status(200).json({ ok: true });
  }

  const BOT_TOKEN = process.env.BOT_TOKEN;
  const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID;
  const BASE_URL = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'https://project-xorn6.vercel.app';

  // 处理 QStash 回调（真正发送相册的地方）
  if (req.headers['upstash-signature'] || req.query?.finalize === '1') {
    try {
      const { mediaGroupId, chatId } = req.body || {};
      if (!mediaGroupId) return res.status(200).json({ ok: true });

      const key = `media_group:${mediaGroupId}`;
      const messageIds = await redis.lrange(key, 0, -1);

      if (messageIds && messageIds.length > 0) {
        // 只发送一次完整的一组
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: TARGET_GROUP_ID,
            from_chat_id: chatId,
            message_ids: messageIds.map(id => parseInt(id))
          })
        });

        // 清理
        await redis.del(key);
        await redis.del(`replied:${mediaGroupId}`);
      }
    } catch (e) {
      console.error(e);
    }
    return res.status(200).json({ ok: true });
  }

  // 正常消息处理
  if (message.forward_origin || message.forward_from || message.forward_from_chat || message.forward_date) {
    try {
      const mediaGroupId = message.media_group_id;

      if (mediaGroupId) {
        // 收集消息 ID
        const key = `media_group:${mediaGroupId}`;
        await redis.rpush(key, message.message_id.toString());
        await redis.expire(key, 30);

        // 只回复一次
        const repliedKey = `replied:${mediaGroupId}`;
        const alreadyReplied = await redis.get(repliedKey);
        if (!alreadyReplied) {
          await redis.set(repliedKey, '1', { ex: 30 });
          await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: message.chat.id,
              text: '✅ 已收到相册，正在处理...'
            })
          });
        }

        // 每次都重新安排一个 2.5 秒后的任务（最后一次会生效）
        await qstash.publishJSON({
          url: `${BASE_URL}/api/webhook?finalize=1`,
          body: {
            mediaGroupId,
            chatId: message.chat.id
          },
          delay: 3, // 3秒后执行
        });

      } else {
        // 单条消息
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: TARGET_GROUP_ID,
            from_chat_id: message.chat.id,
            message_id: message.message_id
          })
        });

        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: message.chat.id,
            text: '✅ 已干净转发到私有群'
          })
        });
      }
    } catch (err) {
      console.error(err);
    }
  } else {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: message.chat.id,
        text: '请直接把喜欢的消息转发给我，我会去掉转发标识后发到你的私有群。'
      })
    });
  }

  return res.status(200).json({ ok: true });
}

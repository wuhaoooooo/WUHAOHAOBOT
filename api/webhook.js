import { Redis } from '@upstash/redis';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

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

  // 判断是不是转发消息
  if (message.forward_origin || message.forward_from || message.forward_from_chat || message.forward_date) {
    try {
      const mediaGroupId = message.media_group_id;

      if (mediaGroupId) {
        // 是相册，把当前消息 ID 存进 Redis
        const key = `media_group:${mediaGroupId}`;
        await redis.rpush(key, message.message_id);
        await redis.expire(key, 10); // 10秒后自动过期

        // 获取目前已收集到的所有消息 ID
        const messageIds = await redis.lrange(key, 0, -1);

        // 如果收集到的数量比较多，或者这是最后几条，尝试一起复制
        // 这里简单处理：每次都尝试用 copyMessages 复制当前已有的
        if (messageIds.length >= 1) {
          await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: TARGET_GROUP_ID,
              from_chat_id: message.chat.id,
              message_ids: messageIds.map(id => parseInt(id))
            })
          });
        }

        // 只回复一次确认
        const repliedKey = `replied:${mediaGroupId}`;
        const alreadyReplied = await redis.get(repliedKey);
        if (!alreadyReplied) {
          await redis.set(repliedKey, '1', { ex: 10 });
          await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: message.chat.id,
              text: '✅ 已干净转发到私有群（相册）'
            })
          });
        }

      } else {
        // 普通单条消息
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

import { Redis } from '@upstash/redis';
import { Client } from '@upstash/qstash';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

const QUIET_SEC = 3;
const MAX_WAIT_SEC = 10;

export default async function handler(req, res) {
  const requiredEnv = [
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'QSTASH_TOKEN',
    'BOT_TOKEN',
    'TARGET_GROUP_ID',
  ];
  const missing = requiredEnv.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    console.error('缺少环境变量', missing);
    return res.status(500).json({ error: '缺少环境变量', missing });
  }

  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  const BOT_TOKEN = process.env.BOT_TOKEN;
  const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID;
  const BASE_URL = process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : 'https://project-xorn6.vercel.app';

  const isCallback = req.query?.finalize === '1';
  if (isCallback) {
    try {
      const { mediaGroupId, chatId } = req.body || {};
      if (!mediaGroupId) return res.status(200).json({ ok: true });

      const sentFlag = await redis.get(`sent:${mediaGroupId}`);
      if (sentFlag) {
        return res.status(200).json({ ok: true, note: '已经发送过，跳过' });
      }

      const collecting = await redis.get(`collecting:${mediaGroupId}`);
      if (collecting) {
        return res.status(200).json({ ok: true, note: '还在收集，跳过' });
      }

      const key = `media_group:${mediaGroupId}`;
      const rawIds = await redis.lrange(key, 0, -1);
      const messageIds = rawIds.map(Number).sort((a, b) => a - b);

      if (!messageIds || messageIds.length === 0) {
        return res.status(200).json({ ok: true });
      }

      await redis.set(`sent:${mediaGroupId}`, '1', { ex: MAX_WAIT_SEC + 5 });

      const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TARGET_GROUP_ID,
          from_chat_id: chatId,
          message_ids: messageIds,
        }),
      });
      const tgResult = await tgResp.json();
      console.log('copyMessages result', tgResult);

      await redis.del(key);
      await redis.del(`replied:${mediaGroupId}`);
      await redis.del(`collecting:${mediaGroupId}`);
    } catch (e) {
      console.error('相册回调异常', e);
    }
    return res.status(200).json({ ok: true });
  }

  const update = req.body;
  const message = update.message;
  if (!message) {
    return res.status(200).json({ ok: true });
  }

  const isForwardedToBot =
    message.forward_origin ||
    message.forward_from ||
    message.forward_from_chat ||
    message.forward_date;

  if (!isForwardedToBot) {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: message.chat.id,
        text: '👉 使用方法：把外部群消息转发给我，我会清除转发标记，复制发送到你的私有群。',
      }),
    });
    return res.status(200).json({ ok: true });
  }

  const mediaGroupId = message.media_group_id;
  if (mediaGroupId) {
    if (await redis.get(`sent:${mediaGroupId}`)) {
      return res.status(200).json({ ok: true });
    }

    const key = `media_group:${mediaGroupId}`;
    await redis.rpush(key, message.message_id.toString());
    await redis.expire(key, MAX_WAIT_SEC + 5);

    await redis.set(`collecting:${mediaGroupId}`, '1', { ex: QUIET_SEC });

    const repliedKey = `replied:${mediaGroupId}`;
    const alreadyReplied = await redis.get(repliedKey);
    if (!alreadyReplied) {
      await redis.set(repliedKey, '1', { ex: MAX_WAIT_SEC });
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: '✅ 收到相册，等待收集完成...',
        }),
      });
    }

    await qstash.publishJSON({
      url: `${BASE_URL}/api/webhook?finalize=1`,
      body: { mediaGroupId, chatId: message.chat.id },
      delay: QUIET_SEC,
    });
  } else {
    const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TARGET_GROUP_ID,
        from_chat_id: message.chat.id,
        message_id: message.message_id,
      }),
    });
    const tgResult = await tgResp.json();
    console.log('copyMessage single result', tgResult);
    if (!tgResult.ok) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: '❌ 转发失败，请检查 Bot 权限。',
        }),
      });
    } else {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: '✅ 已清除转发标记，复制发送到私有群',
        }),
      });
    }
  }

  return res.status(200).json({ ok: true });
}

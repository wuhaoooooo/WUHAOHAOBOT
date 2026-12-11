import { Redis } from '@upstash/redis';
import { Client } from '@upstash/qstash';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID;
const BASE_URL = process.env.VERCEL_URL
  ? `https://${process.env.VERCEL_URL}`
  : 'https://project-xorn6.vercel.app';
const DELAY_SEC = 3;
const EXPIRE_SEC = 30;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  if (!BOT_TOKEN || !TARGET_GROUP_ID) {
    console.error('缺少 BOT_TOKEN / TARGET_GROUP_ID');
    return res.status(200).json({ ok: true });
  }

  const update = req.body;
  const message = update.message;
  if (!message) {
    return res.status(200).json({ ok: true });
  }

  // 相册最终回调入口
  if (req.query?.finalize === '1') {
    try {
      const { mediaGroupId, chatId } = req.body || {};
      if (!mediaGroupId || !chatId) {
        return res.status(200).json({ ok: true });
      }

      const lockKey = `finalize_lock:${mediaGroupId}`;
      const acquired = await redis.set(lockKey, '1', { ex: 5, nx: true });
      if (!acquired) {
        console.log('相册已经在处理，跳过', mediaGroupId);
        return res.status(200).json({ ok: true });
      }

      const key = `media_group:${mediaGroupId}`;
      const repliedKey = `replied:${mediaGroupId}`;
      const rawIds = await redis.lrange(key, 0, -1);
      let messageIds = rawIds.map(Number).filter(Boolean);
      // 排序 + 去重，满足 copyMessages 严格递增要求
      messageIds = [...new Set(messageIds)].sort((a, b) => a - b);
      console.log('相册准备发送，ids：', messageIds);

      if (messageIds.length === 0) {
        await redis.del(lockKey);
        return res.status(200).json({ ok: true });
      }

      let tgJson;
      try {
        const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: TARGET_GROUP_ID,
            from_chat_id: chatId,
            message_ids: messageIds
          })
        });
        tgJson = await tgResp.json();
        console.log('copyMessages 返回：', tgJson);
      } catch (e) {
        console.error('批量复制异常，降级逐条发送', e);
        tgJson = { ok: false };
      }

      if (!tgJson.ok) {
        // 降级：一条一条复制
        console.log('降级逐条复制相册');
        for (const mid of messageIds) {
          try {
            await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: TARGET_GROUP_ID,
                from_chat_id: chatId,
                message_id: mid
              })
            });
          } catch (e) {
            console.error('单条相册复制失败 mid', mid, e);
          }
        }
      }

      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: '✅ 已干净转发到私有群（相册）'
        })
      });

      await redis.del([key, repliedKey, lockKey]);
    } catch (e) {
      console.error('finalize 整体异常：', e);
    }
    return res.status(200).json({ ok: true });
  }

  const isForwarded =
    !!message.forward_origin ||
    !!message.forward_from ||
    !!message.forward_from_chat ||
    !!message.forward_date;

  if (!isForwarded) {
    try {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: '请直接把喜欢的消息转发给我，我会去掉转发标识后发到你的私有群。'
        })
      });
    } catch (e) {
      console.error('hint msg error:', e);
    }
    return res.status(200).json({ ok: true });
  }

  const mediaGroupId = message.media_group_id;

  if (mediaGroupId) {
    const key = `media_group:${mediaGroupId}`;
    const repliedKey = `replied:${mediaGroupId}`;

    await redis.rpush(key, String(message.message_id));
    await redis.expire(key, EXPIRE_SEC);

    const alreadyReplied = await redis.get(repliedKey);
    if (!alreadyReplied) {
      await redis.set(repliedKey, '1', { ex: EXPIRE_SEC });
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: '⏳ 已收到相册，正在处理...'
        })
      });
    }

    // 防抖：deduplicationId 用 mediaGroupId，重复 publish 会被 QStash 去重
    const publishResult = await qstash.publishJSON({
      url: `${BASE_URL}/api/webhook?finalize=1`,
      body: {
        mediaGroupId,
        chatId: message.chat.id
      },
      delay: DELAY_SEC,
      deduplicationId: mediaGroupId
    });
    console.log('QStash publish result', publishResult);
  } else {
    // 单条转发
    try {
      const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TARGET_GROUP_ID,
          from_chat_id: message.chat.id,
          message_id: message.message_id
        })
      });
      const tgJson = await tgResp.json();
      console.log('copyMessage result:', tgJson);

      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chat.id,
          text: tgJson.ok
            ? '✅ 已干净转发到私有群'
            : '⚠️ 转发失败，请重试'
        })
      });
    } catch (e) {
      console.error('single copy error:', e);
    }
  }

  return res.status(200).json({ ok: true });
}

import { Redis } from '@upstash/redis';
import { Client, verifySignature } from '@upstash/qstash';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });

const REQUIRED_ENV = [
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'QSTASH_TOKEN',
  'BOT_TOKEN',
  'TARGET_GROUP_ID',
];

// 安静等待：收到一张图之后多久没有新图才允许发送
const QUIET_SEC = 3;
// 兜底上限：最多等待多久，防止相册卡死一直不发
const MAX_WAIT_SEC = 10;

export default async function handler(req, res) {
  const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    return res.status(500).json({ error: '缺少环境变量', missing });
  }

  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true });
  }

  const BOT_TOKEN = process.env.BOT_TOKEN!;
  const TARGET_GROUP_ID = process.env.TARGET_GROUP_ID!;
  const BASE_URL = process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : 'https://project-xorn6.vercel.app';

  const signature = req.headers['upstash-signature'] as string | undefined;
  const isQstashCallback =
    signature &&
    (await verifySignature({
      signature,
      body: JSON.stringify(req.body ?? {}),
      currentSigningKey: qstash.signingKey,
      nextSigningKey: qstash.nextSigningKey,
    }));

  if (isQstashCallback || req.query?.finalize === '1') {
    try {
      const { mediaGroupId, chatId } = req.body || {};
      if (!mediaGroupId) return res.status(200).json({ ok: true });

      // 已经发过，直接终止，这是最重要的防重复闸门
      const sentFlag = await redis.get(`sent:${mediaGroupId}`);
      if (sentFlag) {
        return res.status(200).json({ ok: true });
      }

      // 还在安静收集期，不发送
      const collecting = await redis.get(`collecting:${mediaGroupId}`);
      if (collecting) {
        return res.status(200).json({ ok: true });
      }

      const key = `media_group:${mediaGroupId}`;
      const messageIds = await redis.lrange(key, 0, -1);

      if (!messageIds || messageIds.length === 0) {
        return res.status(200).json({ ok: true });
      }

      // 发送前上锁，防止并发任务抢发
      await redis.set(`sent:${mediaGroupId}`, '1', { ex: MAX_WAIT_SEC + 5 });

      const tgResp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TARGET_GROUP_ID,
          from_chat_id: chatId,
          message_ids: messageIds.map((id) => Number(id)),
        }),
      });
      const tgResult = await tgResp.json();
      if (!tgResult.ok) {
        console.error('copyMessages 失败', tgResult);
      }

      // 清理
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
    // 如果已经标记发送，不再处理这一组后续消息
    if (await redis.get(`sent:${mediaGroupId}`)) {
      return res.status(200).json({ ok: true });
    }

    const key = `media_group:${mediaGroupId}`;
    await redis.rpush(key, message.message_id.toString());
    await redis.expire(key, MAX_WAIT_SEC + 5);

    // 刷新收集标记：只要还有新图进来，这个 key 就活着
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

    // 每次都排延迟任务，但是只有满足条件 + 没有上锁的那一次会真正发出
    await qstash.publishJSON({
      url: `${BASE_URL}/api/webhook?finalize=1`,
      body: { mediaGroupId, chatId: message.chat.id },
      delay: QUIET_SEC,
    });
  } else {
    // 单条消息逻辑不变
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
    if (!tgResult.ok) {
      console.error('copyMessage 单条复制失败', tgResult);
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

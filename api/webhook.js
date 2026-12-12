import { Redis } from "@upstash/redis";
import { QStash } from "@upstash/qstash";
import axios from "axios";

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new QStash(process.env.QSTASH_TOKEN);
const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_CHAT_ID = process.env.TARGET_CHAT_ID;
const BASE_URL = process.env.BASE_URL;

async function copyMessage(fromChatId, messageId) {
  return axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: fromChatId,
    message_id: messageId,
  });
}

async function copyMessages(fromChatId, messageIds) {
  return axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessages`, {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: fromChatId,
    message_ids: messageIds,
  });
}

export default async function handler(req, res) {
  try {
    // QStash 延时回调：执行相册发送
    if (req.query.action === "sendAlbum") {
      const mgId = req.query.mediaGroupId;
      const keyList = `album:${mgId}:ids`;
      const keyScheduled = `album:${mgId}:scheduled`;

      const msgIds = await redis.lrange(keyList, 0, -1);
      console.log("📤 相册回调执行，mediaGroupId:", mgId, "ids:", msgIds);

      if (msgIds.length > 0) {
        try {
          await copyMessages(req.body.fromChatId, msgIds);
          console.log("✅ 相册发送成功", mgId);
        } catch (e) {
          console.error("❌ copyMessages 相册失败：", e.response?.data || e.message);
        }
      } else {
        console.log("⚠️ 相册消息列表为空", mgId);
      }

      await redis.del(keyList);
      await redis.del(keyScheduled);
      return res.status(200).json({ ok: true });
    }

    // Telegram 原生 webhook 推送
    const update = req.body;
    if (!update?.message) return res.status(200).json({ ok: true });

    const msg = update.message;
    const fromChatId = msg.chat.id;

    // 相册处理
    if (msg.media_group_id) {
      const mgId = msg.media_group_id;
      const keyList = `album:${mgId}:ids`;
      const keyScheduled = `album:${mgId}:scheduled`;

      await redis.rpush(keyList, msg.message_id);
      await redis.expire(keyList, 1800);

      const alreadyScheduled = await redis.get(keyScheduled);
      if (!alreadyScheduled) {
        await redis.set(keyScheduled, "1", { ex: 1800 });
        await qstash.publishJSON({
          url: `${BASE_URL}/api/webhook?action=sendAlbum&mediaGroupId=${mgId}`,
          delay: 3000,
          body: { mediaGroupId: mgId, fromChatId },
        });
        console.log("✅ 相册新建调度：", mgId);
      } else {
        console.log("ℹ️ 相册已调度，仅追加消息：", mgId);
      }
      return res.status(200).json({ ok: true });
    }

    // 普通单张图片/消息直接转发
    if (msg.photo || msg.video || msg.document) {
      await copyMessage(fromChatId, msg.message_id);
      console.log("✅ 单条复制成功", msg.message_id);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("webhook 异常：", err);
    return res.status(500).json({ error: err.message });
  }
}

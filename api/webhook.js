import { Redis } from "@upstash/redis";
import { Client } from "@upstash/qstash";
import axios from "axios";

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const qstash = new Client({ token: process.env.QSTASH_TOKEN });
const BOT_TOKEN = process.env.BOT_TOKEN;
const TARGET_CHAT_ID = process.env.TARGET_CHAT_ID;
const BASE_URL = process.env.BASE_URL;

async function copyMessage(chatId, messageId) {
  return axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: chatId,
    message_id: messageId
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false });
  }

  const body = req.body;

  // QStash 回调
  if (req.query.action === "sendAlbum") {
    const mgId = body.mgId;
    const fromChatId = body.fromChatId;
    const keyList = `album:${mgId}:list`;
    const keyFlag = `album:${mgId}:done`;

    const msgIds = await redis.lrange(keyList, 0, -1);
    console.log("📤 相册回调，ids:", msgIds);

    if (msgIds.length > 0) {
      try {
        for (const mid of msgIds) {
          await copyMessage(fromChatId, Number(mid));
        }
        console.log("✅ 相册全部发送完成", mgId);
      } catch (e) {
        console.error("❌ 相册发送失败：", e.response?.data || e.message);
      }
    } else {
      console.log("⚠️ 相册列表为空", mgId);
    }
    await redis.del(keyList);
    await redis.del(keyFlag);
    return res.status(200).json({ ok: true });
  }

  // Telegram 推送
  if (body.message) {
    const msg = body.message;
    if (!msg.media_group_id) {
      // 不是相册，直接转发
      try {
        await copyMessage(msg.chat.id, msg.message_id);
      } catch (e) {
        console.error("❌ 单条转发失败", e.response?.data);
      }
      return res.status(200).json({ ok: true });
    }

    // 是相册，存入 redis
    const mgId = msg.media_group_id;
    const keyList = `album:${mgId}:list`;
    const keyFlag = `album:${mgId}:done`;

    await redis.rpush(keyList, msg.message_id);
    await redis.expire(keyList, 60);

    // 防止重复发定时任务
    const alreadyScheduled = await redis.get(keyFlag);
    if (!alreadyScheduled) {
      await redis.set(keyFlag, "1", { ex: 60 });
      await qstash.publishJSON({
        url: `${BASE_URL}/api/webhook?action=sendAlbum`,
        body: {
          mgId,
          fromChatId: msg.chat.id
        },
        delay: 1500
      });
      console.log("✅ 相册新建调度", mgId);
    } else {
      console.log("ℹ️ 相册已在调度中", mgId);
    }
  }

  return res.status(200).json({ ok: true });
}

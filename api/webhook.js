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
      // 优先使用 copyMessages（支持一次复制多条，更接近原格式）
      // 因为 webhook 是一条一条来的，这里先复制当前这一条
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/copyMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TARGET_GROUP_ID,
          from_chat_id: message.chat.id,
          message_id: message.message_id
        })
      });

      // 只在第一条时回复确认，避免刷屏
      if (!message.media_group_id || message.media_group_id.endsWith('1') || !message.media_group_id) {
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

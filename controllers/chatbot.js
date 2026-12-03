const { executeChatbotTurn } = require("../services/chatbotService");

function sendSseEvent(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

module.exports.handleChat = async (req, res) => {
  const { message, history, pageContext } = req.body || {};

  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "Please enter a message." });
  }

  try {
    const result = await executeChatbotTurn({
      message,
      history,
      user: req.user,
      pageContext,
    });
    return res.json(result);
  } catch (err) {
    console.error("Chatbot error:", err);
    return res.status(500).json({
      reply: "I ran into an unexpected error while looking up Wanderlust stays. Please try again in a moment.",
      listings: [],
      suggestions: ["Show top trending stays right now", "Find stays under ₹5,000 per night"],
      toolsUsed: [],
      fallbackUsed: true,
    });
  }
};

module.exports.handleChatStream = async (req, res) => {
  const { message, history, pageContext } = req.body || {};

  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "Please enter a message." });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  let closed = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      closed = true;
    }
  });

  try {
    const result = await executeChatbotTurn({
      message,
      history,
      user: req.user,
      pageContext,
      onStatus: (label) => {
        if (!closed) sendSseEvent(res, "status", { label });
      },
      onDelta: (text) => {
        if (!closed) sendSseEvent(res, "delta", { text });
      },
    });

    if (!closed) {
      sendSseEvent(res, "done", result);
      res.end();
    }
  } catch (err) {
    console.error("Chatbot stream error:", err);
    if (!closed) {
      sendSseEvent(res, "error", {
        message: "Something went wrong while generating a response. Please try again.",
      });
      res.end();
    }
  }
};

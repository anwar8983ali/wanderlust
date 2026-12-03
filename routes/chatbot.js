const express = require("express");
const router = express.Router();
const chatbotController = require("../controllers/chatbot");

router.post("/chatbot", chatbotController.handleChat);
router.post("/chatbot/stream", chatbotController.handleChatStream);

module.exports = router;

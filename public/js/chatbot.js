(() => {
  const STORAGE_KEY = "wanderlust_chat_session_v2";
  const MAX_STORED_MESSAGES = 30;

  const chatBtn = document.getElementById("chatbot-btn");
  const chatPanel = document.getElementById("chatbot-panel");
  const closeBtn = document.getElementById("chat-close-btn");
  const expandBtn = document.getElementById("chat-expand-btn");
  const newChatBtn = document.getElementById("chat-new-btn");
  const contextBar = document.getElementById("chat-context-bar");
  const contextLabel = document.getElementById("chat-context-label");
  const messagesDiv = document.getElementById("chat-messages");
  const chatForm = document.getElementById("chat-form");
  const input = document.getElementById("chat-input");
  const sendBtn = document.getElementById("send-btn");

  if (!chatBtn || !chatPanel || !messagesDiv || !chatForm || !input || !sendBtn) {
    return;
  }

  let messages = [];
  let isBusy = false;

  // Feature-detected auto-grow fallback for browsers without CSS field-sizing: content
  if (!window.CSS?.supports?.("field-sizing", "content") && input.parentElement) {
    const syncReplica = () => {
      input.parentElement.dataset.replicatedValue = input.value;
    };
    input.addEventListener("input", syncReplica);
    syncReplica();
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isSafeUrl(rawUrl) {
    const url = String(rawUrl || "").trim();
    if (!url) return false;
    if (url.startsWith("/") && !url.startsWith("//")) return true;
    try {
      const parsed = new URL(url, window.location.origin);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  function formatInlineMarkdown(escapedLine) {
    const codeTokens = [];
    let text = escapedLine.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `@@INLINE_CODE_${idx}@@`;
    });

    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawHref) => {
      const unescapedHref = rawHref.replace(/&amp;/g, "&");
      if (!isSafeUrl(unescapedHref)) return label;
      const isExternal = /^https?:\/\//i.test(unescapedHref) && !unescapedHref.startsWith(window.location.origin);
      const targetAttr = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
      return `<a href="${escapeHtml(unescapedHref)}"${targetAttr}>${label}</a>`;
    });

    text = text
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>")
      .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>")
      .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

    text = text.replace(/@@INLINE_CODE_(\d+)@@/g, (_, idx) => codeTokens[Number(idx)] || "");
    return text;
  }

  function isTableSeparatorRow(line) {
    return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  }

  function parseTableCells(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map((cell) => cell.trim());
  }

  function renderMarkdown(rawText) {
    if (!rawText) return "";

    const codeBlocks = [];
    const normalized = String(rawText).replace(/\r\n/g, "\n");
    const withPlaceholders = normalized.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = escapeHtml(lang || "text");
      const safeCode = escapeHtml(code.replace(/\n$/, ""));
      codeBlocks.push(
        `<div class="chat-code-block"><div class="chat-code-header"><span>${safeLang}</span></div><pre><code>${safeCode}</code></pre></div>`
      );
      return `\n@@CODE_BLOCK_${idx}@@\n`;
    });

    const lines = escapeHtml(withPlaceholders).split("\n");
    const htmlParts = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      const codeMatch = trimmed.match(/^@@CODE_BLOCK_(\d+)@@$/);
      if (codeMatch) {
        htmlParts.push(codeBlocks[Number(codeMatch[1])] || "");
        i += 1;
        continue;
      }

      // Heading
      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        htmlParts.push(`<h${level}>${formatInlineMarkdown(headingMatch[2])}</h${level}>`);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        htmlParts.push("<hr>");
        i += 1;
        continue;
      }

      // Markdown table
      if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
        const headers = parseTableCells(trimmed);
        i += 2; // skip header + separator
        const rows = [];
        while (i < lines.length && lines[i].trim().includes("|")) {
          rows.push(parseTableCells(lines[i].trim()));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${formatInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, colIdx) => `<td>${formatInlineMarkdown(r[colIdx] || "")}</td>`)
                .join("")}</tr>`
          )
          .join("")}</tbody>`;
        htmlParts.push(`<div class="chat-table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      // Blockquote (escaped '&gt;')
      if (trimmed.startsWith("&gt;")) {
        const quoteLines = [];
        while (i < lines.length && lines[i].trim().startsWith("&gt;")) {
          quoteLines.push(lines[i].trim().replace(/^&gt;\s?/, ""));
          i += 1;
        }
        htmlParts.push(`<blockquote><p>${quoteLines.map(formatInlineMarkdown).join("<br>")}</p></blockquote>`);
        continue;
      }

      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        htmlParts.push(`<ul>${items.map((item) => `<li>${formatInlineMarkdown(item)}</li>`).join("")}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i += 1;
        }
        htmlParts.push(`<ol>${items.map((item) => `<li>${formatInlineMarkdown(item)}</li>`).join("")}</ol>`);
        continue;
      }

      // Paragraph
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (
          !cur ||
          /^@@CODE_BLOCK_\d+@@$/.test(cur) ||
          /^(#{1,4})\s+/.test(cur) ||
          /^(?:-{3,}|\*{3,}|_{3,})$/.test(cur) ||
          cur.startsWith("&gt;") ||
          /^[-*+]\s+/.test(cur) ||
          /^\d+\.\s+/.test(cur) ||
          (cur.includes("|") && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1]))
        ) {
          break;
        }
        paraLines.push(cur);
        i += 1;
      }
      if (paraLines.length > 0) {
        htmlParts.push(`<p>${paraLines.map(formatInlineMarkdown).join("<br>")}</p>`);
      }
    }

    return htmlParts.join("");
  }

  function getPageContext() {
    const pathname = window.location.pathname || "/";
    const match = pathname.match(/^\/listings\/([a-f\d]{24})(?:\/|$)/i);
    const currentListingId = match ? match[1] : null;
    const params = new URLSearchParams(window.location.search);
    const activeCategory = params.get("category") || null;

    let currentListingTitle = null;
    if (currentListingId) {
      const heading = document.querySelector(".container h2");
      if (heading?.textContent?.trim()) {
        currentListingTitle = heading.textContent.trim();
      }
    }

    return {
      pathname,
      currentListingId,
      activeCategory,
      currentListingTitle,
    };
  }

  function updateContextBanner() {
    const ctx = getPageContext();
    if (!contextBar || !contextLabel) return;

    if (ctx.currentListingTitle) {
      contextLabel.textContent = `Viewing: ${ctx.currentListingTitle}`;
      contextBar.hidden = false;
    } else if (ctx.currentListingId) {
      contextLabel.textContent = "Viewing a listing page";
      contextBar.hidden = false;
    } else if (ctx.activeCategory) {
      contextLabel.textContent = `Browsing category: ${ctx.activeCategory}`;
      contextBar.hidden = false;
    } else {
      contextBar.hidden = true;
    }
  }

  function buildStarterPrompts() {
    const ctx = getPageContext();
    if (ctx.currentListingId) {
      const name = ctx.currentListingTitle || "this stay";
      return [
        `Summarize guest reviews for ${name}`,
        "Calculate cost for 3 nights and 2 spots here",
        "Check upcoming booked dates for this stay",
        "Find similar stays at a lower price",
      ];
    }
    return [
      "Show top trending stays right now",
      "Find listings under ₹5,000 per night",
      "Compare Mountains vs Amazing pools stays",
      "Which stays have the highest guest ratings?",
    ];
  }

  function saveMessages() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_STORED_MESSAGES)));
    } catch {
      // Ignore storage quota errors
    }
  }

  function loadMessages() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function scrollToBottom() {
    messagesDiv.scrollTop = messagesDiv.scrollHeight;
  }

  function createListingCardEl(listing) {
    const card = document.createElement("a");
    card.className = "chat-listing-card";
    card.href = isSafeUrl(listing.url) ? listing.url : `/listings/${encodeURIComponent(listing.id)}`;

    if (listing.imageUrl && isSafeUrl(listing.imageUrl)) {
      const img = document.createElement("img");
      img.className = "chat-listing-thumb";
      img.src = listing.imageUrl;
      img.alt = listing.title || "Listing photo";
      img.loading = "lazy";
      img.addEventListener("error", () => {
        const placeholder = document.createElement("div");
        placeholder.className = "chat-listing-thumb chat-listing-thumb--placeholder";
        placeholder.innerHTML = '<i class="fa-regular fa-compass"></i>';
        img.replaceWith(placeholder);
      });
      card.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "chat-listing-thumb chat-listing-thumb--placeholder";
      placeholder.innerHTML = '<i class="fa-regular fa-compass"></i>';
      card.appendChild(placeholder);
    }

    const info = document.createElement("div");
    info.className = "chat-listing-info";

    const top = document.createElement("div");
    top.className = "chat-listing-top";

    const titleEl = document.createElement("h4");
    titleEl.className = "chat-listing-title";
    titleEl.textContent = listing.title || "Untitled stay";
    top.appendChild(titleEl);

    if (listing.avgRating != null) {
      const ratingEl = document.createElement("span");
      ratingEl.className = "chat-listing-rating";
      ratingEl.textContent = `★ ${listing.avgRating}`;
      top.appendChild(ratingEl);
    }

    const locEl = document.createElement("div");
    locEl.className = "chat-listing-loc";
    const place = [listing.location, listing.country].filter(Boolean).join(", ");
    locEl.textContent = [place, listing.category].filter(Boolean).join(" · ");

    const bottom = document.createElement("div");
    bottom.className = "chat-listing-bottom";

    const priceEl = document.createElement("span");
    priceEl.className = "chat-listing-price";
    priceEl.textContent = `${listing.priceFormatted || "N/A"} / night`;

    const metaEl = document.createElement("span");
    metaEl.className = "chat-listing-meta";
    metaEl.textContent = `${listing.totalSpots || 1} spot${(listing.totalSpots || 1) > 1 ? "s" : ""}`;

    bottom.append(priceEl, metaEl);
    info.append(top, locEl, bottom);
    card.appendChild(info);
    return card;
  }

  function renderWelcomeState() {
    messagesDiv.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "chat-welcome";

    const hero = document.createElement("div");
    hero.className = "chat-welcome-hero";

    const badge = document.createElement("div");
    badge.className = "chat-welcome-badge";
    badge.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i><span>Wanderlust Concierge</span>';

    const heading = document.createElement("h3");
    heading.className = "chat-welcome-heading";
    heading.textContent = "How can I help plan your stay?";

    const copy = document.createElement("p");
    copy.className = "chat-welcome-copy";
    copy.textContent =
      "Ask me to search listings by location, budget, category, or ratings, summarize guest reviews, compare stays, or check live availability & stay costs.";

    hero.append(badge, heading, copy);
    wrap.appendChild(hero);

    const grid = document.createElement("div");
    grid.className = "chat-starter-grid";
    buildStarterPrompts().forEach((promptText) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chat-starter-btn";
      const span = document.createElement("span");
      span.textContent = promptText;
      const icon = document.createElement("i");
      icon.className = "fa-solid fa-arrow-right";
      btn.append(span, icon);
      btn.addEventListener("click", () => submitUserPrompt(promptText));
      grid.appendChild(btn);
    });

    wrap.appendChild(grid);
    messagesDiv.appendChild(wrap);
  }

  function createAssistantMessageElement(msg, isLatest) {
    const row = document.createElement("div");
    row.className = "chat-msg chat-msg--assistant";

    const meta = document.createElement("div");
    meta.className = "chat-assistant-meta";

    const label = document.createElement("div");
    label.className = "chat-assistant-label";
    label.innerHTML =
      '<span class="chat-assistant-dot"><i class="fa-solid fa-compass"></i></span><span>Wanderlust Assistant</span>';

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "chat-copy-btn";
    copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i><span>Copy</span>';
    copyBtn.addEventListener("click", async () => {
      const textToCopy = msg.text || "";
      if (!textToCopy) return;
      try {
        await navigator.clipboard.writeText(textToCopy);
        copyBtn.innerHTML = '<i class="fa-solid fa-check"></i><span>Copied</span>';
        setTimeout(() => {
          copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i><span>Copy</span>';
        }, 1600);
      } catch {
        // Ignore clipboard denial
      }
    });

    meta.append(label, copyBtn);
    row.appendChild(meta);

    const statusEl = document.createElement("div");
    statusEl.className = "chat-status-indicator";
    statusEl.hidden = true;
    statusEl.innerHTML =
      '<span class="chat-pulse-dots"><span></span><span></span><span></span></span><span class="chat-status-text">Thinking...</span>';
    row.appendChild(statusEl);

    const bodyEl = document.createElement("div");
    bodyEl.className = "chat-markdown";
    bodyEl.innerHTML = renderMarkdown(msg.text || "");
    row.appendChild(bodyEl);

    const cardsContainer = document.createElement("div");
    cardsContainer.className = "chat-listing-cards";
    if (Array.isArray(msg.listings) && msg.listings.length > 0) {
      msg.listings.forEach((listing) => cardsContainer.appendChild(createListingCardEl(listing)));
    } else {
      cardsContainer.hidden = true;
    }
    row.appendChild(cardsContainer);

    const suggestionsContainer = document.createElement("div");
    suggestionsContainer.className = "chat-suggestions";
    if (isLatest && Array.isArray(msg.suggestions) && msg.suggestions.length > 0) {
      msg.suggestions.forEach((suggestion) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chat-suggestion-chip";
        chip.textContent = suggestion;
        chip.addEventListener("click", () => submitUserPrompt(suggestion));
        suggestionsContainer.appendChild(chip);
      });
    } else {
      suggestionsContainer.hidden = true;
    }
    row.appendChild(suggestionsContainer);

    return { row, statusEl, bodyEl, cardsContainer, suggestionsContainer };
  }

  function renderAllMessages() {
    if (messages.length === 0) {
      renderWelcomeState();
      return;
    }

    messagesDiv.innerHTML = "";
    messages.forEach((msg, index) => {
      if (msg.role === "user") {
        const row = document.createElement("div");
        row.className = "chat-msg chat-msg--user";
        const bubble = document.createElement("div");
        bubble.className = "chat-user-bubble";
        bubble.textContent = msg.text;
        row.appendChild(bubble);
        messagesDiv.appendChild(row);
      } else {
        const isLatest = index === messages.length - 1;
        const { row } = createAssistantMessageElement(msg, isLatest);
        messagesDiv.appendChild(row);
      }
    });
    scrollToBottom();
  }

  function setBusy(busy) {
    isBusy = busy;
    sendBtn.disabled = busy;
    input.disabled = false;
  }

  function buildHistoryPayload() {
    return messages
      .filter((m) => (m.role === "user" || m.role === "model") && typeof m.text === "string" && m.text.trim())
      .slice(-12)
      .map((m) => ({ role: m.role, text: m.text }));
  }

  async function requestStreamResponse(payload, handlers) {
    const res = await fetch("/chatbot/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const contentType = res.headers.get("content-type") || "";
    if (!res.ok || !res.body || !contentType.includes("text/event-stream")) {
      const fallbackRes = await fetch("/chatbot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!fallbackRes.ok) {
        throw new Error(`HTTP ${fallbackRes.status}`);
      }
      return fallbackRes.json();
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalPayload = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";

      for (const frame of frames) {
        let eventName = "message";
        const dataLines = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length === 0) continue;
        let parsed;
        try {
          parsed = JSON.parse(dataLines.join("\n"));
        } catch {
          continue;
        }

        if (eventName === "status") {
          handlers.onStatus?.(parsed.label);
        } else if (eventName === "delta") {
          handlers.onDelta?.(parsed.text || "");
        } else if (eventName === "done") {
          finalPayload = parsed;
        } else if (eventName === "error") {
          throw new Error(parsed.message || "Chat request failed");
        }
      }
    }

    return finalPayload;
  }

  async function submitUserPrompt(rawText) {
    const text = String(rawText || "").trim();
    if (!text || isBusy) return;

    const historyBeforeTurn = buildHistoryPayload();

    // Remove previous suggestion chips visually so only latest message shows them
    messagesDiv.querySelectorAll(".chat-suggestions").forEach((el) => {
      el.hidden = true;
    });

    if (messages.length === 0) {
      messagesDiv.innerHTML = "";
    }

    const userMsg = { role: "user", text };
    messages.push(userMsg);

    const userRow = document.createElement("div");
    userRow.className = "chat-msg chat-msg--user";
    const userBubble = document.createElement("div");
    userBubble.className = "chat-user-bubble";
    userBubble.textContent = text;
    userRow.appendChild(userBubble);
    messagesDiv.appendChild(userRow);

    input.value = "";
    if (input.parentElement?.dataset) {
      input.parentElement.dataset.replicatedValue = "";
    }

    const assistantMsg = { role: "model", text: "", listings: [], suggestions: [] };
    const ui = createAssistantMessageElement(assistantMsg, true);
    ui.statusEl.hidden = false;
    messagesDiv.appendChild(ui.row);
    scrollToBottom();

    setBusy(true);
    let streamedText = "";
    let renderScheduled = false;

    const scheduleStreamRender = () => {
      if (renderScheduled) return;
      renderScheduled = true;
      requestAnimationFrame(() => {
        renderScheduled = false;
        ui.bodyEl.innerHTML = renderMarkdown(streamedText);
        scrollToBottom();
      });
    };

    try {
      const ctx = getPageContext();
      const result = await requestStreamResponse(
        {
          message: text,
          history: historyBeforeTurn,
          pageContext: {
            pathname: ctx.pathname,
            currentListingId: ctx.currentListingId,
            activeCategory: ctx.activeCategory,
          },
        },
        {
          onStatus: (label) => {
            if (!streamedText) {
              const statusTextEl = ui.statusEl.querySelector(".chat-status-text");
              if (statusTextEl && label) statusTextEl.textContent = label;
              ui.statusEl.hidden = false;
              scrollToBottom();
            }
          },
          onDelta: (delta) => {
            ui.statusEl.hidden = true;
            streamedText += delta;
            assistantMsg.text = streamedText;
            scheduleStreamRender();
          },
        }
      );

      ui.statusEl.hidden = true;
      const finalReply = result?.reply || streamedText || "Sorry, I couldn't generate a response.";
      assistantMsg.text = finalReply;
      assistantMsg.listings = Array.isArray(result?.listings) ? result.listings : [];
      assistantMsg.suggestions = Array.isArray(result?.suggestions) ? result.suggestions : [];

      ui.bodyEl.innerHTML = renderMarkdown(finalReply);

      if (assistantMsg.listings.length > 0) {
        ui.cardsContainer.innerHTML = "";
        assistantMsg.listings.forEach((listing) => {
          ui.cardsContainer.appendChild(createListingCardEl(listing));
        });
        ui.cardsContainer.hidden = false;
      }

      if (assistantMsg.suggestions.length > 0) {
        ui.suggestionsContainer.innerHTML = "";
        assistantMsg.suggestions.forEach((suggestion) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "chat-suggestion-chip";
          chip.textContent = suggestion;
          chip.addEventListener("click", () => submitUserPrompt(suggestion));
          ui.suggestionsContainer.appendChild(chip);
        });
        ui.suggestionsContainer.hidden = false;
      }

      messages.push(assistantMsg);
      saveMessages();
      scrollToBottom();
    } catch (err) {
      ui.statusEl.hidden = true;
      assistantMsg.text =
        "I had trouble connecting right now. Please check your connection or try again.";
      ui.bodyEl.innerHTML = renderMarkdown(assistantMsg.text);
      messages.push(assistantMsg);
      saveMessages();
      scrollToBottom();
    } finally {
      setBusy(false);
      input.focus();
    }
  }

  chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    submitUserPrompt(input.value);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitUserPrompt(input.value);
    }
  });

  // Expand / compact panel
  if (expandBtn) {
    expandBtn.addEventListener("click", () => {
      const expanded = chatPanel.getAttribute("data-expanded") === "true";
      const next = !expanded;
      chatPanel.setAttribute("data-expanded", String(next));
      expandBtn.setAttribute("aria-pressed", String(next));
      expandBtn.setAttribute("aria-label", next ? "Compact chat size" : "Expand chat size");
      expandBtn.innerHTML = next
        ? '<i class="fa-solid fa-compress"></i>'
        : '<i class="fa-solid fa-expand"></i>';
    });
  }

  // New chat reset
  if (newChatBtn) {
    newChatBtn.addEventListener("click", () => {
      if (isBusy) return;
      messages = [];
      try {
        sessionStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
      renderWelcomeState();
      input.focus();
    });
  }

  // Accessibility: manage aria-expanded and focus return on popover open/close
  chatPanel.addEventListener("toggle", (event) => {
    const isOpen = event.newState === "open";
    chatBtn.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      updateContextBanner();
      scrollToBottom();
      requestAnimationFrame(() => input.focus());
    } else if (!chatPanel.contains(document.activeElement)) {
      // Return focus to trigger when closed from inside the popover (e.g., Close button)
      if (document.activeElement === document.body || document.activeElement === null) {
        chatBtn.focus();
      }
    }
  });

  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      requestAnimationFrame(() => chatBtn.focus());
    });
  }

  // Allow Esc inside manual popover panel to close and restore focus
  chatPanel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (typeof chatPanel.hidePopover === "function") {
        chatPanel.hidePopover();
      } else {
        chatPanel.classList.remove(":popover-open");
      }
      chatBtn.focus();
    }
  });

  // Initialize state on load
  messages = loadMessages();
  updateContextBanner();
  renderAllMessages();
})();

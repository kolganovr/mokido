const { sendCommandToPlugin } = require("./dispatch");
const { captureOptions } = require("./result");

// figma_create_ui_card: builds the script for the card and runs it in the plugin.
async function createUiCard(args) {
  // Every user-supplied string below is spliced into generated JS source.
  // Escaping only double quotes let a backslash ("C:\Users\x") or a newline
  // produce a SyntaxError — and a trailing backslash escape the closing
  // quote. JSON.stringify emits a complete, correctly escaped JS literal.
  const jsStr = (value) => JSON.stringify(String(value == null ? "" : value));

  const hexToRgb = (hex) => {
    let c = String(hex || "").trim().replace("#", "");
    if (c.length === 3) c = c.split("").map(x => x + x).join("");
    if (!/^[0-9a-fA-F]{6}$/.test(c)) {
      throw new Error(`Invalid hex color "${hex}". Use a 3- or 6-digit hex value such as "#F5F0FF".`);
    }
    const num = parseInt(c, 16);
    return { r: ((num >> 16) & 255) / 255, g: ((num >> 8) & 255) / 255, b: (num & 255) / 255 };
  };

  const title = args.title || "Figma AI Bridge";
  const subtitle = args.subtitle || "Real-time two-way bridge between AI assistants and Figma canvas.";
  const badgeText = args.badge_text || "✨ Live Bridge";
  const buttonText = args.button_text || "Explore Features →";
  const bgColor = args.bg_color || "#F5F0FF";
  // Numbers are interpolated bare into the generated source, so coerce
  // rather than trusting the client to have honoured the schema.
  const width = Number.isFinite(Number(args.width)) && Number(args.width) > 0
    ? Math.round(Number(args.width))
    : 400;

  const rgb = hexToRgb(bgColor);

  const code = `
          const card = figma.createFrame();
          card.name = "UI Card - " + ${jsStr(title)};
          card.layoutMode = "VERTICAL";
          card.primaryAxisSizingMode = "AUTO";
          card.counterAxisSizingMode = "FIXED";
          card.resize(${width}, 100);
          card.paddingTop = 28;
          card.paddingBottom = 28;
          card.paddingLeft = 28;
          card.paddingRight = 28;
          card.itemSpacing = 16;
          card.cornerRadius = 20;
          card.clipsContent = true;
          card.fills = [{ type: 'SOLID', color: { r: ${rgb.r}, g: ${rgb.g}, b: ${rgb.b} } }];
          card.effects = [{
            type: 'DROP_SHADOW',
            color: { r: 0.1, g: 0.05, b: 0.2, a: 0.08 },
            offset: { x: 0, y: 10 },
            radius: 24,
            spread: 0,
            visible: true,
            blendMode: 'NORMAL'
          }];

          ${badgeText ? `
          const badge = figma.createFrame();
          badge.name = "Badge";
          badge.layoutMode = "HORIZONTAL";
          badge.primaryAxisSizingMode = "AUTO";
          badge.counterAxisSizingMode = "AUTO";
          badge.paddingTop = 4;
          badge.paddingBottom = 4;
          badge.paddingLeft = 10;
          badge.paddingRight = 10;
          badge.cornerRadius = 100;
          badge.clipsContent = true;
          badge.fills = [{ type: 'SOLID', color: { r: 0.90, g: 0.84, b: 0.98 } }];

          const badgeTextNode = figma.createText();
          badgeTextNode.characters = ${jsStr(badgeText)};
          badgeTextNode.fontSize = 11;
          badgeTextNode.fontName = { family: "Inter", style: "Medium" };
          badgeTextNode.fills = [{ type: 'SOLID', color: { r: 0.45, g: 0.25, b: 0.75 } }];
          badge.appendChild(badgeTextNode);
          card.appendChild(badge);
          ` : ""}

          const titleText = figma.createText();
          titleText.characters = ${jsStr(title)};
          titleText.fontSize = 22;
          titleText.fontName = { family: "Inter", style: "Bold" };
          titleText.fills = [{ type: 'SOLID', color: { r: 0.15, g: 0.12, b: 0.25 } }];
          card.appendChild(titleText);

          ${subtitle ? `
          const subText = figma.createText();
          subText.characters = ${jsStr(subtitle)};
          subText.fontSize = 14;
          subText.fontName = { family: "Inter", style: "Regular" };
          subText.fills = [{ type: 'SOLID', color: { r: 0.45, g: 0.42, b: 0.55 } }];
          subText.layoutAlign = "STRETCH";
          card.appendChild(subText);
          ` : ""}

          ${buttonText ? `
          const btn = figma.createFrame();
          btn.name = "Action Button";
          btn.layoutMode = "HORIZONTAL";
          btn.primaryAxisSizingMode = "FIXED";
          btn.counterAxisSizingMode = "AUTO";
          btn.primaryAxisAlignItems = "CENTER";
          btn.counterAxisAlignItems = "CENTER";
          btn.layoutAlign = "STRETCH";
          btn.paddingTop = 12;
          btn.paddingBottom = 12;
          btn.paddingLeft = 0;
          btn.paddingRight = 0;
          btn.cornerRadius = 12;
          btn.clipsContent = true;
          btn.fills = [{ type: 'SOLID', color: { r: 0.55, g: 0.40, b: 0.95 } }];

          const btnText = figma.createText();
          btnText.characters = ${jsStr(buttonText)};
          btnText.fontSize = 14;
          btnText.fontName = { family: "Inter", style: "Medium" };
          btnText.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
          btn.appendChild(btnText);
          card.appendChild(btn);
          ` : ""}

          figma.currentPage.appendChild(card);
          const freePos = getFreePosition(${width}, 200, { gap: 80 });
          card.x = freePos.x;
          card.y = freePos.y;
          figma.currentPage.selection = [card];
          return "Created UI Card with ID: " + card.id;
        `;

  const response = await sendCommandToPlugin({
    code,
    description: `Create card "${title}"`,
    writes: true,
    capture: true,
    ...captureOptions(args)
  });

  const content = [];
  content.push({ type: "text", text: String(response.result) });
  if (response.screenshot) {
    const cleanB64 = response.screenshot.replace(/^data:image\/\w+;base64,/, "");
    content.push({
      type: "image",
      data: cleanB64,
      mimeType: "image/png"
    });
  }

  return { content };
}

module.exports = { createUiCard };

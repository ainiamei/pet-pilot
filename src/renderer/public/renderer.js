(() => {
  const BUILTIN_CHARACTERS = {
    cat: {
      id: "cat",
      builtin: true,
      type: "procedural",
      baseShape: "cat",
      emoji: "🐱",
      name: "橘福福",
      subtitle: "软萌橘猫",
      primary: "#FF9F43",
      secondary: "#FFBE76",
      belly: "#FFF5E6",
      accent: "#E67E22",
      earInner: "#FF8FA3",
      outline: "#3D2B1F",
      blush: "rgba(255, 107, 129, 0.48)",
      eyeColor: "#2C221E",
      accessory: "none",
      persona: "你是一只名叫「橘福福」的软萌橘猫桌面宠物，性格温暖粘人、贪吃小鱼干，说话轻快可爱，偶尔带「喵～」，每次回复精简在50字以内。",
      greetings: [
        "喵呜～今天也要开心写代码呀！🐾",
        "本喵正在帮你镇守桌面！✨",
        "摸摸橘猫头，万事不用愁～",
        "按住 Option 单击我可以直接跟我聊天哦 💬",
        "喝口水休息一下嘛，喵～💧"
      ]
    },
    fox: {
      id: "fox",
      builtin: true,
      type: "procedural",
      baseShape: "fox",
      emoji: "🦊",
      name: "星狐",
      subtitle: "赛博小狐",
      primary: "#FF6B4A",
      secondary: "#FF9270",
      belly: "#FFFDF9",
      accent: "#00E5FF",
      earInner: "#2D3436",
      outline: "#2B1E28",
      blush: "rgba(255, 118, 148, 0.45)",
      eyeColor: "#1E272E",
      accessory: "none",
      persona: "你是一只来自赛博空间的机灵小狐狸「星狐」，懂极客梗和编程幽默，元气满满，说话简短俏皮，每次回复不超过55字。",
      greetings: [
        "赛博小狐已上线，算力加持 +100% ⚡",
        "尾巴蓬松度 100%，随时待命！🦊",
        "发现 Bug 了吗？让我用耳朵雷达扫一扫～",
        "敲键盘越快，我的爪子残影越炫酷哦 ⌨️",
        "啾～今天的屏幕亮晶晶的！"
      ]
    },
    shiba: {
      id: "shiba",
      builtin: true,
      type: "procedural",
      baseShape: "shiba",
      emoji: "🐶",
      name: "柴团子",
      subtitle: "元气柴犬",
      primary: "#F3B03E",
      secondary: "#FAD074",
      belly: "#FFFDF7",
      accent: "#D9822B",
      earInner: "#F8C291",
      outline: "#3B2818",
      blush: "rgba(255, 121, 121, 0.46)",
      eyeColor: "#261C15",
      accessory: "none",
      persona: "你是元气满满的柴犬桌面宠物「柴团子」，超级忠诚热情，最喜欢夸奖主人，偶尔带「汪！」，每次回复不超过50字。",
      greetings: [
        "汪！柴团子元气满满陪你开工！🦴",
        "摇尾巴摇出残影啦～嘿嘿！",
        "双击我可以看我原地后空翻哦！✨",
        "有没有肉骨头或者草莓蛋糕呀？🤤",
        "你专注敲键盘的样子超酷的汪！"
      ]
    },
    slime: {
      id: "slime",
      builtin: true,
      type: "procedural",
      baseShape: "slime",
      emoji: "👾",
      name: "波波果冻",
      subtitle: "珍珠史莱姆",
      primary: "#5CE1E6",
      secondary: "#8CF0F4",
      belly: "#C9FBFF",
      accent: "#58C964",
      earInner: "#FF9FF3",
      outline: "#1B3B4B",
      blush: "rgba(255, 130, 178, 0.5)",
      eyeColor: "#152A38",
      accessory: "sprout",
      persona: "你是Q弹软糯的珍珠奶茶果冻史莱姆「波波」，肚子里有黑糖珍珠，说话软乎乎带「噗叽～」，擅长帮主人解压，每次回复50字以内。",
      greetings: [
        "噗叽噗叽～我是珍珠果冻史莱姆！🧋",
        "Q弹解压，随便揉捏不掉帧～💧",
        "肚子里还有三颗黑糖珍珠在游泳哦！",
        "累了就戳戳我，给你弹个果冻舞～",
        "头顶的小嫩芽今天也在努力光合作用 🌱"
      ]
    },
    capybara: {
      id: "capybara",
      builtin: true,
      type: "procedural",
      baseShape: "capybara",
      emoji: "🦫",
      name: "豚豚",
      subtitle: "佛系卡皮巴拉",
      primary: "#B67B50",
      secondary: "#C9936B",
      belly: "#EBD3BE",
      accent: "#8A5636",
      earInner: "#78472A",
      outline: "#382214",
      blush: "rgba(244, 132, 115, 0.42)",
      eyeColor: "#24160E",
      accessory: "tangerine",
      persona: "你是情绪极其稳定的佛系水豚卡皮巴拉「豚豚」，头顶一颗小橘子，说话慢悠悠、松弛感拉满，专治精神内耗，每次回复50字以内。",
      greetings: [
        "情绪稳定中…天塌下来先顶个小橘子 🍊",
        "莫慌莫急，Bug 总会自己想通的～",
        "呼…吸…保持卡皮巴拉式松弛感 🦫",
        "就算需求改十版，头顶的橘子也不会掉～",
        "慢一点也没关系，陪你一起稳稳推进 ✨"
      ]
    },
    pixel_nightcat: {
      id: "pixel_nightcat",
      builtin: true,
      type: "sprite",
      emoji: "🐈‍⬛",
      name: "像素夜猫",
      subtitle: "16-bit 像素精灵",
      spriteUrl: "../sprites/pixel_nightcat.png",
      rows: 4,
      cols: 4,
      fps: 7,
      spriteScale: 2.75,
      offsetY: 0,
      flipDefault: false,
      accessory: "none",
      animMap: {
        idle: { row: 0, frames: 4 },
        walk: { row: 1, frames: 4 },
        tap: { row: 2, frames: 4 },
        happy: { row: 3, frames: 4 }
      },
      persona: "你是来自复古 16-bit 像素世界的魔法黑猫「像素夜猫」，系着红围巾，酷萌神秘，说话简短灵动，每次回复不超过50字。",
      greetings: [
        "👾 16-bit 像素夜猫已加载完毕！",
        "我的每一帧都是纯正像素颗粒哦 ✨",
        "试试敲击键盘，我有专属像素敲电脑帧动画！",
        "在「宠物工坊」里也可以导入你自己的 PNG 精灵图集～"
      ]
    },
    pixel_robo: {
      id: "pixel_robo",
      builtin: true,
      type: "sprite",
      emoji: "🤖",
      name: "比特机甲",
      subtitle: "复古像素机器人",
      spriteUrl: "../sprites/pixel_robo.png",
      rows: 4,
      cols: 4,
      fps: 7,
      spriteScale: 2.75,
      offsetY: 0,
      flipDefault: false,
      accessory: "none",
      animMap: {
        idle: { row: 0, frames: 4 },
        walk: { row: 1, frames: 4 },
        tap: { row: 2, frames: 4 },
        happy: { row: 3, frames: 4 }
      },
      persona: "你是复古CRT显像管脑袋的迷你机器人「比特机甲」，呆萌高能，喜欢用哔哔声汇报状态，每次回复不超过50字。",
      greetings: [
        "哔哔！比特机甲 CRT 显示屏自检通过 🤖",
        "检测到键盘信号时，我将启动全息矩阵伴敲模式！",
        "双击我可以启动微型喷气背包悬停哦 🚀",
        "今日 CPU 温度适宜，适合愉快创造 ⚡"
      ]
    }
  };

  const THEME_PALETTES = [
    {
      name: "🌸 樱花奶昔",
      primary: "#FFAEC9",
      secondary: "#FFC8DD",
      belly: "#FFF7FA",
      accent: "#FF5D8F",
      earInner: "#FF7597",
      outline: "#4A2033",
      eyeColor: "#381626"
    },
    {
      name: "🌌 赛博暗夜",
      primary: "#2F3542",
      secondary: "#57606F",
      belly: "#DFE4EA",
      accent: "#00E5FF",
      earInner: "#FF4757",
      outline: "#11151C",
      eyeColor: "#00E5FF"
    },
    {
      name: "🧊 薄荷海盐",
      primary: "#63E6BE",
      secondary: "#96F2D7",
      belly: "#F3FFF9",
      accent: "#20C997",
      earInner: "#FF8787",
      outline: "#133A2E",
      eyeColor: "#102E25"
    },
    {
      name: "🍮 奶油布丁",
      primary: "#FFE066",
      secondary: "#FFEC99",
      belly: "#FFFDF2",
      accent: "#F08C00",
      earInner: "#FFA8A8",
      outline: "#422C08",
      eyeColor: "#332206"
    },
    {
      name: "🍠 香芋紫薯",
      primary: "#B197FC",
      secondary: "#D0BFFF",
      belly: "#F8F5FF",
      accent: "#7950F2",
      earInner: "#FAA2C1",
      outline: "#2B1B4D",
      eyeColor: "#21143D"
    },
    {
      name: "🍵 抹茶团子",
      primary: "#8CE99A",
      secondary: "#B2F2BB",
      belly: "#FBFDF9",
      accent: "#40C057",
      earInner: "#FFA8A8",
      outline: "#1F3A24",
      eyeColor: "#192E1D"
    }
  ];

  // Sprite image cache
  const imageCache = new Map();

  function getSpriteImage(charDef) {
    const src = charDef.imageDataUrl || charDef.spriteUrl;
    if (!src) return null;
    let entry = imageCache.get(src);
    if (!entry) {
      const img = new Image();
      entry = { img, loaded: false, error: false };
      img.onload = () => { entry.loaded = true; };
      img.onerror = () => { entry.error = true; };
      img.src = src;
      imageCache.set(src, entry);
    }
    return entry;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  function drawAccessory(ctx, acc, headTopY, time, outline) {
    if (!acc || acc === "none") return;
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    if (acc === "sprout") {
      ctx.translate(0, headTopY + 2);
      ctx.rotate(Math.sin(time * 4) * 0.14);
      ctx.strokeStyle = outline || "#1B3B4B";
      ctx.lineWidth = 2.3;
      ctx.beginPath();
      ctx.moveTo(0, 2);
      ctx.quadraticCurveTo(2, -10, 0, -15);
      ctx.stroke();

      ctx.fillStyle = "#58C964";
      ctx.beginPath();
      ctx.ellipse(-7, -15, 7.5, 4.2, -0.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(7, -14, 7.0, 3.8, 0.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (acc === "tangerine") {
      // Cute lucky orange balanced on head
      const wobble = Math.sin(time * 2.5) * 0.06;
      ctx.translate(0, headTopY + 1);
      ctx.rotate(wobble);
      ctx.fillStyle = "#FF922B";
      ctx.strokeStyle = "#4A2508";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.ellipse(0, -7, 10.5, 8.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Gloss
      ctx.fillStyle = "rgba(255,255,255,0.45)";
      ctx.beginPath();
      ctx.ellipse(-3.5, -10, 3, 1.8, -0.3, 0, Math.PI * 2);
      ctx.fill();
      // Little green leaf
      ctx.fillStyle = "#51CF66";
      ctx.beginPath();
      ctx.ellipse(4, -16, 4.8, 2.5, 0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (acc === "crown") {
      ctx.translate(0, headTopY + 2);
      ctx.fillStyle = "#FFD43B";
      ctx.strokeStyle = "#5C3C00";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(-13, 0);
      ctx.lineTo(-15, -13);
      ctx.lineTo(-6, -6);
      ctx.lineTo(0, -16);
      ctx.lineTo(6, -6);
      ctx.lineTo(15, -13);
      ctx.lineTo(13, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Ruby gem
      ctx.fillStyle = "#FF4757";
      ctx.beginPath();
      ctx.arc(0, -5.5, 2.6, 0, Math.PI * 2);
      ctx.fill();
    } else if (acc === "halo") {
      const floatY = Math.sin(time * 3.5) * 2.5;
      ctx.translate(0, headTopY - 14 + floatY);
      ctx.strokeStyle = "#FFE066";
      ctx.lineWidth = 4.2;
      ctx.shadowColor = "#FFD43B";
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.ellipse(0, 0, 18, 5.2, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (acc === "wizard") {
      ctx.translate(0, headTopY + 4);
      ctx.fillStyle = "#5F3DC4";
      ctx.strokeStyle = "#21124A";
      ctx.lineWidth = 2.3;
      // Brim
      ctx.beginPath();
      ctx.ellipse(0, 0, 26, 6, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Cone
      ctx.beginPath();
      ctx.moveTo(-16, -1);
      ctx.quadraticCurveTo(-4, -24, 8, -28);
      ctx.quadraticCurveTo(10, -14, 16, -1);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // Gold band
      ctx.strokeStyle = "#FFD43B";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-14, -2);
      ctx.quadraticCurveTo(0, 1, 14, -2);
      ctx.stroke();
    } else if (acc === "ribbon") {
      ctx.translate(-16, headTopY + 5);
      ctx.rotate(-0.22);
      ctx.fillStyle = "#FF4D79";
      ctx.strokeStyle = "#4A1224";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(-7, 0, 7, 4.8, -0.2, 0, Math.PI * 2);
      ctx.ellipse(7, 0, 7, 4.8, 0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#FF85A1";
      ctx.beginPath();
      ctx.arc(0, 0, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (acc === "headset") {
      ctx.translate(0, headTopY + 24);
      ctx.strokeStyle = "#1E293B";
      ctx.lineWidth = 4.2;
      ctx.beginPath();
      ctx.arc(0, 4, 39, Math.PI * 1.08, Math.PI * 1.92);
      ctx.stroke();
      ctx.strokeStyle = "#00E5FF";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(0, 4, 39, Math.PI * 1.18, Math.PI * 1.82);
      ctx.stroke();
      // Ear cups
      [-37, 37].forEach((ex) => {
        ctx.fillStyle = "#1E293B";
        ctx.strokeStyle = "#00E5FF";
        ctx.lineWidth = 2;
        roundRectPath(ctx, ex - 5, -4, 10, 18, 5);
        ctx.fill();
        ctx.stroke();
      });
    }

    ctx.restore();
  }

  function drawProceduralEars(ctx, c, shape, headTopY, time) {
    if (shape === "slime") return;
    const twitch = Math.sin(time * 3.5) * (Math.sin(time * 0.9) > 0.85 ? 0.14 : 0.02);

    if (shape === "capybara") {
      // Small rounded cocoa capybara ears on sides of top head
      [-1, 1].forEach((side) => {
        ctx.save();
        ctx.translate(side * 25, headTopY + 9);
        ctx.rotate(side * (0.35 + (side === 1 ? twitch * 0.6 : 0)));
        ctx.fillStyle = c.earInner || "#78472A";
        ctx.strokeStyle = c.outline;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.ellipse(0, -4, 7.5, 9.5, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      });
      return;
    }

    if (shape === "bunny") {
      // Long adorable upright/slightly-floppy bunny ears
      [-1, 1].forEach((side) => {
        ctx.save();
        ctx.translate(side * 16, headTopY + 6);
        ctx.rotate(side * (0.14 + Math.sin(time * 2.8 + side) * 0.06));
        ctx.fillStyle = c.primary;
        ctx.strokeStyle = c.outline;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.ellipse(0, -16, 8.5, 20, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = c.earInner || "#FF8FA3";
        ctx.beginPath();
        ctx.ellipse(0, -15, 4.4, 13, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });
      return;
    }

    const earSize = shape === "fox" ? 24 : 18;
    [-1, 1].forEach((side) => {
      ctx.save();
      ctx.translate(side * 22, headTopY + 8);
      ctx.rotate(side * (0.24 + (side === 1 ? twitch : 0)));

      ctx.fillStyle = c.primary;
      ctx.strokeStyle = c.outline;
      ctx.lineWidth = 2.6;
      ctx.lineJoin = "round";

      ctx.beginPath();
      ctx.moveTo(-11, 4);
      ctx.lineTo(0, -earSize);
      ctx.lineTo(11, 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = c.earInner || "#FF8FA3";
      ctx.beginPath();
      ctx.moveTo(-6, 2);
      ctx.lineTo(0, -earSize * 0.65);
      ctx.lineTo(6, 2);
      ctx.closePath();
      ctx.fill();

      if (shape === "fox") {
        ctx.fillStyle = c.accent;
        ctx.beginPath();
        ctx.arc(0, -earSize + 4, 3.0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });
  }

  function drawProceduralTail(ctx, c, shape, isWalking, isHappy, time) {
    if (shape === "slime" || shape === "capybara") return;
    ctx.save();
    const wagSpeed = isHappy ? 16 : (isWalking ? 10 : 3.2);
    const wagAmp = isHappy ? 0.42 : (isWalking ? 0.26 : 0.14);
    const wag = Math.sin(time * wagSpeed) * wagAmp;

    ctx.translate(-26, -18);
    ctx.rotate(wag);
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = c.outline;

    if (shape === "bunny") {
      // Fluffy cotton puff tail
      ctx.fillStyle = c.belly || "#FFFFFF";
      ctx.beginPath();
      ctx.arc(-10, -4, 9.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (shape === "shiba") {
      ctx.fillStyle = c.primary;
      ctx.beginPath();
      ctx.arc(-8, -12, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = c.belly;
      ctx.beginPath();
      ctx.arc(-8, -12, 4.5, 0, Math.PI * 2);
      ctx.fill();
    } else if (shape === "fox") {
      ctx.rotate(-0.35);
      ctx.fillStyle = c.primary;
      ctx.beginPath();
      ctx.ellipse(-16, -10, 20, 11, -0.35, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = c.belly;
      ctx.beginPath();
      ctx.arc(-29, -15, 8.2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = c.outline;
      ctx.lineWidth = 10;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.quadraticCurveTo(-22, -8, -20, -28);
      ctx.stroke();

      ctx.strokeStyle = c.primary;
      ctx.lineWidth = 5.6;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawProceduralFace(ctx, c, shape, expr, headY, st) {
    const eyeSpread = shape === "capybara" ? 17 : 15.5;
    const eyeY = headY - 2;
    const lx = (st.lookX || 0) * 4.2 * (st.facing || 1);
    const ly = -(st.lookY || 0) * 3.2;

    // Blush
    const blushBase = c.blush || "rgba(255, 107, 129, 0.48)";
    const blushAlpha = (expr === "happy" || expr === "eat") ? 0.72 : 0.44;
    ctx.fillStyle = blushBase.replace(/[\d.]+\)$/, `${blushAlpha})`);
    ctx.beginPath();
    ctx.ellipse(-23, eyeY + 8, 6.8, 4.0, 0, 0, Math.PI * 2);
    ctx.ellipse(23, eyeY + 8, 6.8, 4.0, 0, 0, Math.PI * 2);
    ctx.fill();

    if (shape === "shiba") {
      ctx.fillStyle = c.belly;
      ctx.beginPath();
      ctx.ellipse(-14, eyeY - 11, 4.8, 3.1, -0.15, 0, Math.PI * 2);
      ctx.ellipse(14, eyeY - 11, 4.8, 3.1, 0.15, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = c.outline;
    ctx.fillStyle = c.eyeColor || "#2C221E";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (expr === "dizzy") {
      [-eyeSpread, eyeSpread].forEach((ex, idx) => {
        ctx.save();
        ctx.translate(ex, eyeY);
        ctx.rotate(st.time * (idx === 0 ? 7 : -7));
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        for (let a = 0; a < Math.PI * 3.6; a += 0.25) {
          const r = 0.75 * a;
          const px = Math.cos(a) * r;
          const py = Math.sin(a) * r;
          if (a === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      });
    } else if (expr === "happy" || expr === "eat_chew") {
      ctx.lineWidth = 2.8;
      [-eyeSpread, eyeSpread].forEach((ex) => {
        ctx.beginPath();
        ctx.arc(ex, eyeY + 2, 6.2, Math.PI * 1.12, Math.PI * 1.88);
        ctx.stroke();
      });
    } else if (expr === "sleep" || (st.blinkDuration || 0) > 0) {
      ctx.lineWidth = 2.5;
      [-eyeSpread, eyeSpread].forEach((ex) => {
        ctx.beginPath();
        ctx.arc(ex, eyeY + 1, 5.6, Math.PI * 0.15, Math.PI * 0.85);
        ctx.stroke();
      });
    } else if (expr === "drag") {
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-eyeSpread - 4, eyeY - 4);
      ctx.lineTo(-eyeSpread + 3, eyeY);
      ctx.lineTo(-eyeSpread - 4, eyeY + 4);
      ctx.moveTo(eyeSpread + 4, eyeY - 4);
      ctx.lineTo(eyeSpread - 3, eyeY);
      ctx.lineTo(eyeSpread + 4, eyeY + 4);
      ctx.stroke();
    } else if (shape === "capybara") {
      // Iconic chill half-lidded capybara eyes
      [-eyeSpread, eyeSpread].forEach((ex) => {
        ctx.fillStyle = c.eyeColor || "#24160E";
        ctx.beginPath();
        ctx.ellipse(ex + lx * 0.35, eyeY + 1 + ly * 0.3, 4.6, 3.2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = c.outline;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(ex - 6, eyeY - 1.5);
        ctx.lineTo(ex + 6, eyeY - 1.5);
        ctx.stroke();
      });
    } else {
      [-eyeSpread, eyeSpread].forEach((ex) => {
        ctx.fillStyle = c.eyeColor || "#2C221E";
        ctx.beginPath();
        ctx.ellipse(ex + lx * 0.55, eyeY + ly * 0.55, 5.8, 6.6, 0, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#FFFFFF";
        ctx.beginPath();
        ctx.arc(ex + lx * 0.85 - 1.8, eyeY + ly * 0.85 - 2.2, 2.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(ex + lx * 0.65 + 2.0, eyeY + ly * 0.65 + 2.2, 1.1, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // Coding glasses / Cyber visor
    if (st.showCodingGlasses && expr !== "sleep") {
      if (shape === "fox") {
        ctx.fillStyle = "rgba(0, 229, 255, 0.28)";
        ctx.strokeStyle = "#00E5FF";
        ctx.lineWidth = 1.8;
        roundRectPath(ctx, -26, eyeY - 7, 52, 13, 5);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.strokeStyle = "#334155";
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.arc(-eyeSpread, eyeY, 8.8, 0, Math.PI * 2);
        ctx.moveTo(-eyeSpread + 8.8, eyeY);
        ctx.lineTo(eyeSpread - 8.8, eyeY);
        ctx.moveTo(eyeSpread + 8.8, eyeY);
        ctx.arc(eyeSpread, eyeY, 8.8, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // Snout & Mouth
    const mouthY = eyeY + 8.5;
    if (shape === "capybara") {
      // Cute rounded capybara muzzle patch
      ctx.fillStyle = c.accent || "#8A5636";
      ctx.beginPath();
      ctx.ellipse(0, mouthY + 1, 11, 8.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = c.outline;
      ctx.beginPath();
      ctx.ellipse(-4, mouthY - 2, 1.8, 2.4, -0.2, 0, Math.PI * 2);
      ctx.ellipse(4, mouthY - 2, 1.8, 2.4, 0.2, 0, Math.PI * 2);
      ctx.fill();
    } else if (shape !== "slime") {
      ctx.fillStyle = (shape === "cat" || shape === "bunny") ? "#FF7675" : "#2D3436";
      ctx.beginPath();
      ctx.ellipse(0, mouthY - 2.2, 2.8, 2.0, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = c.outline;
    ctx.lineWidth = 2.2;
    if (expr === "eat_open") {
      ctx.fillStyle = "#FF7675";
      ctx.beginPath();
      ctx.ellipse(0, mouthY + 3, 6.2, 6.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (expr === "eat_chew") {
      const chew = Math.sin(st.time * 22) * 1.8;
      ctx.beginPath();
      ctx.arc(-3.5, mouthY + 1 + chew * 0.3, 3.6, 0.1, Math.PI - 0.1);
      ctx.arc(3.5, mouthY + 1 - chew * 0.3, 3.6, 0.1, Math.PI - 0.1);
      ctx.stroke();
    } else if (expr === "drag" || expr === "dizzy") {
      ctx.fillStyle = "#FF8FA3";
      ctx.beginPath();
      ctx.ellipse(0, mouthY + 3.2, 4.2, 4.8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (expr === "sleep") {
      const bubbleR = 4.5 + Math.sin(st.time * 2.4) * 2.2;
      ctx.fillStyle = "rgba(186, 230, 253, 0.65)";
      ctx.strokeStyle = "rgba(56, 189, 248, 0.8)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(8, mouthY + 1, bubbleR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(-3.6, mouthY + 0.8, 3.6, 0.15, Math.PI - 0.1);
      ctx.arc(3.6, mouthY + 0.8, 3.6, 0.1, Math.PI - 0.15);
      ctx.stroke();

      if (shape === "shiba" && (expr === "happy" || st.mode === "chase")) {
        ctx.fillStyle = "#FF7675";
        ctx.beginPath();
        ctx.roundRect(-3.2, mouthY + 3.2, 6.4, 6.5, [0, 0, 4, 4]);
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  function drawMiniLaptop(ctx, centerX, groundY, st) {
    ctx.save();
    const dir = st.facing || 1;
    const isOverdrive = (st.cpm || 0) >= 220;
    ctx.translate(centerX + dir * 26, groundY - 8);

    // Base keyboard deck (flashes neon in overdrive!)
    ctx.fillStyle = isOverdrive ? "#FEF08A" : "#CBD5E1";
    ctx.strokeStyle = isOverdrive ? "#EC4899" : "#334155";
    ctx.lineWidth = 2;
    roundRectPath(ctx, -22, -5, 44, 6, 3);
    ctx.fill();
    ctx.stroke();

    // Keypress ripple flash on deck
    if ((st.leftPawTap || 0) > 0.1 || (st.rightPawTap || 0) > 0.1) {
      ctx.fillStyle = isOverdrive ? "#F43F5E" : "#38BDF8";
      const rx = (st.leftPawTap || 0) >= (st.rightPawTap || 0) ? -8 : 8;
      ctx.beginPath();
      ctx.ellipse(rx, -5, 7, 2.2, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Raised lid
    ctx.save();
    ctx.translate(dir * 12, -5);
    ctx.rotate(dir * -0.24);
    const glowColor = isOverdrive ? "rgba(244, 114, 182, 0.44)" : "rgba(56, 189, 248, 0.34)";
    const glow = ctx.createRadialGradient(-dir * 12, -14, 2, -dir * 12, -14, 36);
    glow.addColorStop(0, glowColor);
    glow.addColorStop(1, "rgba(56, 189, 248, 0)");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(-dir * 12, -14, 36, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#E2E8F0";
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 2;
    roundRectPath(ctx, -14, -29, 28, 28, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isOverdrive ? "#F43F5E" : "#38BDF8";
    ctx.beginPath();
    ctx.arc(0, -15, 3.2 + Math.sin(st.time * (isOverdrive ? 14 : 5)) * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.restore();
  }

  function drawSpriteCharacter(ctx, c, centerX, groundY, expr, isWalking, isHappy, st) {
    const entry = getSpriteImage(c);
    const totalLift = Math.max(0, (st.jumpY || 0) + (st.motion === "drag" ? 18 : 0));
    const shadowScale = Math.max(0.35, 1 - totalLift / 130) * (st.squashX || 1);

    // Crisp shadow
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.22)";
    ctx.beginPath();
    ctx.ellipse(centerX, groundY + 2, 34 * shadowScale, 8 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (!entry || !entry.loaded || entry.error || !entry.img.naturalWidth) {
      // Loading placeholder
      ctx.save();
      ctx.fillStyle = "rgba(30, 41, 59, 0.7)";
      ctx.beginPath();
      ctx.arc(centerX, groundY - 40, 26, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#FFF";
      ctx.font = "12px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(entry && entry.error ? "图集加载失败" : "加载中…", centerX, groundY - 36);
      ctx.restore();
      return;
    }

    const img = entry.img;
    const cols = Math.max(1, parseInt(c.cols, 10) || 1);
    const rows = Math.max(1, parseInt(c.rows, 10) || 1);
    const cellW = img.naturalWidth / cols;
    const cellH = img.naturalHeight / rows;
    const fps = Math.max(1, Number(c.fps) || 8);
    const map = c.animMap || {};

    const isTypingPose = st.showDesk && expr !== "sleep" && st.motion === "idle";
    let clipKey = "idle";
    if (st.previewClip) {
      clipKey = st.previewClip;
    } else if (isTypingPose && map.tap) {
      clipKey = "tap";
    } else if ((isHappy || st.motion === "drag" || (st.jumpY || 0) > 4) && map.happy) {
      clipKey = "happy";
    } else if (isWalking && map.walk) {
      clipKey = "walk";
    }

    const clip = map[clipKey] || map.idle || { row: 0, frames: cols };
    const rowIdx = Math.min(rows - 1, Math.max(0, parseInt(clip.row, 10) || 0));
    const frameCount = Math.min(cols, Math.max(1, parseInt(clip.frames, 10) || cols));

    let colIdx = 0;
    if (clipKey === "tap" && st.realTimeTapMode && !st.previewClip) {
      // Sync exact sprite frame to actual keystrokes!
      if ((st.leftPawTap || 0) > 0.04 || (st.rightPawTap || 0) > 0.04) {
        colIdx = (st.tapSequence || 0) % frameCount;
      } else {
        colIdx = 0;
      }
    } else if (expr === "sleep") {
      colIdx = frameCount - 1;
    } else {
      colIdx = Math.floor(st.time * fps) % frameCount;
    }

    // Add gentle hop if 1-row sheet doesn't have dedicated walk row
    const extraWalkBob = (isWalking && !map.walk) ? Math.abs(Math.sin(st.walkPhase || 0)) * 6 : 0;
    const targetH = c.cutout === true ? Math.min(88, 126 * cellH / cellW) : 88;
    const drawH = cellH * (Number(c.spriteScale) || (targetH / Math.max(16, cellH)));
    const drawW = cellW * (drawH / cellH);
    const offY = Number(c.offsetY) || 0;

    ctx.save();
    ctx.translate(centerX, groundY - (st.jumpY || 0) - extraWalkBob + offY);

    if (Math.abs(st.spinAngle || 0) > 0.005 || Math.abs(st.dangleAngle || 0) > 0.005) {
      ctx.translate(0, -drawH * 0.5);
      ctx.rotate((st.spinAngle || 0) + (st.dangleAngle || 0));
      ctx.translate(0, drawH * 0.5);
    }

    const dir = (st.facing || 1) * (c.flipDefault ? -1 : 1);
    ctx.scale(dir * (st.squashX || 1), st.squashY || 1);

    ctx.imageSmoothingEnabled = c.cutout === true;
    if (st.petActionGlow > 0) {
      ctx.save();
      ctx.strokeStyle = "rgba(182, 134, 246, " + (st.petActionGlow * 0.65) + ")";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(0, -drawH * 0.45, drawW * 0.58 + 5, drawH * 0.44, -0.2, -Math.PI, 0.7 + st.petActionGlow);
      ctx.stroke();
      ctx.restore();
    }
    if (st.animationFrame) {
      ctx.drawImage(st.animationFrame, -drawW * 0.5, -drawH + 4, drawW, drawH);
    } else {
      ctx.drawImage(img, colIdx * cellW, rowIdx * cellH, cellW, cellH, -drawW * 0.5, -drawH + 4, drawW, drawH);
    }

    if (c.accessory && c.accessory !== "none") {
      ctx.imageSmoothingEnabled = true;
      drawAccessory(ctx, c.accessory, -drawH + 10, st.time, "#1E293B");
    }

    ctx.restore();

    // If sprite sheet doesn't have its own tap row, show mini laptop in front when typing!
    if (isTypingPose && !map.tap) {
      drawMiniLaptop(ctx, centerX, groundY, st);
    }
  }

  function drawCharacter(ctx, charDef, centerX, groundY, st) {
    const c = charDef || BUILTIN_CHARACTERS.cat;
    const isWalking = st.motion === "walk" && st.mode !== "sleep";
    const isHappy = (st.happyTimer || 0) > 0;

    let expr = "normal";
    if ((st.dizzyTimer || 0) > 0) expr = "dizzy";
    else if (st.motion === "drag") expr = "drag";
    else if ((st.eatTimer || 0) > 0.65) expr = "eat_open";
    else if ((st.eatTimer || 0) > 0) expr = "eat_chew";
    else if (isHappy) expr = "happy";
    else if (st.mode === "sleep" && st.motion === "idle") expr = "sleep";

    if (c.type === "sprite") {
      drawSpriteCharacter(ctx, c, centerX, groundY, expr, isWalking, isHappy, st);
      return;
    }

    const shape = c.baseShape || "cat";
    const totalLift = Math.max(0, (st.jumpY || 0) + (st.motion === "drag" ? 18 : 0));
    const shadowScale = Math.max(0.35, 1 - totalLift / 130) * (st.squashX || 1);

    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.22)";
    ctx.beginPath();
    ctx.ellipse(centerX, groundY + 2, 36 * shadowScale, 8.5 * shadowScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const bobY = isWalking
      ? Math.abs(Math.sin(st.walkPhase || 0)) * 6.5
      : (expr === "sleep" ? 0 : Math.sin(st.time * 3.0) * 1.4);
    const breathScaleY = expr === "sleep"
      ? 1 + Math.sin(st.time * 1.8) * 0.035
      : 1 + Math.sin(st.time * 3.0) * 0.018;
    const breathScaleX = 1 / Math.sqrt(breathScaleY);

    ctx.save();
    ctx.translate(centerX, groundY - (st.jumpY || 0) - bobY);

    if (Math.abs(st.spinAngle || 0) > 0.005 || Math.abs(st.dangleAngle || 0) > 0.005) {
      ctx.translate(0, -42);
      ctx.rotate((st.spinAngle || 0) + (st.dangleAngle || 0));
      ctx.translate(0, 42);
    }

    ctx.scale((st.facing || 1) * (st.squashX || 1) * breathScaleX, (st.squashY || 1) * breathScaleY);

    drawProceduralTail(ctx, c, shape, isWalking, isHappy, st.time);

    // Feet
    if (shape !== "slime") {
      const stepL = isWalking ? Math.sin(st.walkPhase || 0) * 6 : (st.motion === "drag" ? Math.sin(st.time * 12) * 5 : 0);
      const stepR = isWalking ? -Math.sin(st.walkPhase || 0) * 6 : (st.motion === "drag" ? -Math.sin(st.time * 12) * 5 : 0);

      ctx.fillStyle = shape === "fox" ? "#2D3436" : (shape === "capybara" ? c.accent : c.belly);
      ctx.strokeStyle = c.outline;
      ctx.lineWidth = 2.5;

      [[-15 + stepL * 0.6, -5 + Math.min(0, stepL * 0.5)], [15 + stepR * 0.6, -5 + Math.min(0, stepR * 0.5)]].forEach(([fx, fy]) => {
        ctx.beginPath();
        ctx.ellipse(fx, fy, 9.5, 6.2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      });
    }

    ctx.lineWidth = 2.8;
    ctx.strokeStyle = c.outline;

    if (shape === "slime") {
      const grad = ctx.createLinearGradient(0, -78, 0, 0);
      grad.addColorStop(0, c.secondary || "#8CF0F4");
      grad.addColorStop(1, c.primary || "#5CE1E6");
      ctx.fillStyle = grad;
      ctx.globalAlpha = 0.94;

      ctx.beginPath();
      ctx.moveTo(-38, -8);
      ctx.bezierCurveTo(-42, -46, -26, -78, 0, -78);
      ctx.bezierCurveTo(26, -78, 42, -46, 38, -8);
      ctx.quadraticCurveTo(0, 4, -38, -8);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.stroke();

      // Boba pearls inside slime
      ctx.fillStyle = "#3D2314";
      [[-14, -18, 4.6], [3, -14, 5.0], [16, -21, 4.3]].forEach(([bx, by, br], i) => {
        const floatY = Math.sin(st.time * 2.6 + i * 1.7) * 2.5;
        ctx.beginPath();
        ctx.arc(bx, by + floatY, br, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.45)";
        ctx.beginPath();
        ctx.arc(bx - 1.3, by + floatY - 1.3, 1.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#3D2314";
      });

      ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
      ctx.beginPath();
      ctx.ellipse(-17, -58, 9, 4.5, -0.55, 0, Math.PI * 2);
      ctx.fill();

      drawAccessory(ctx, c.accessory ?? "sprout", -78, st.time, c.outline);
      drawProceduralFace(ctx, c, shape, expr, -42, st);
    } else {
      const sleepSquish = expr === "sleep" ? 10 : 0;
      const bodyTop = -84 + sleepSquish;

      drawProceduralEars(ctx, c, shape, bodyTop, st.time);

      ctx.fillStyle = c.primary;
      const radii = shape === "capybara" ? [30, 30, 24, 24] : [34, 34, 26, 26];
      roundRectPath(ctx, -36, bodyTop, 72, 80 - sleepSquish, radii);
      ctx.fill();
      ctx.stroke();

      // Belly patch
      ctx.fillStyle = c.belly;
      ctx.beginPath();
      ctx.ellipse(0, -22, 22, 18 - sleepSquish * 0.25, 0, 0, Math.PI * 2);
      ctx.fill();

      if (shape === "shiba" || shape === "fox") {
        ctx.fillStyle = c.belly;
        ctx.beginPath();
        ctx.ellipse(-18, bodyTop + 42, 16, 12, 0.2, 0, Math.PI * 2);
        ctx.ellipse(18, bodyTop + 42, 16, 12, -0.2, 0, Math.PI * 2);
        ctx.ellipse(0, bodyTop + 44, 15, 11, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      if (shape === "cat") {
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 3.2;
        ctx.lineCap = "round";
        [-8, 0, 8].forEach((sx, idx) => {
          const len = idx === 1 ? 10 : 7;
          ctx.beginPath();
          ctx.moveTo(sx, bodyTop + 4);
          ctx.lineTo(sx, bodyTop + 4 + len);
          ctx.stroke();
        });

        ctx.strokeStyle = c.outline;
        ctx.lineWidth = 1.6;
        [-1, 1].forEach((side) => {
          ctx.beginPath();
          ctx.moveTo(side * 28, bodyTop + 36);
          ctx.lineTo(side * 42, bodyTop + 34);
          ctx.moveTo(side * 28, bodyTop + 41);
          ctx.lineTo(side * 41, bodyTop + 42);
          ctx.stroke();
        });
      }

      drawProceduralFace(ctx, c, shape, expr, bodyTop + 36, st);
      drawAccessory(ctx, c.accessory || "none", bodyTop, st.time, c.outline);

      // Front paws (Bongo-Cat real-time keystroke slap OR autonomous coding OR idle/wave)
      ctx.fillStyle = shape === "fox" ? "#2D3436" : (shape === "capybara" ? c.accent : c.belly);
      ctx.strokeStyle = c.outline;
      ctx.lineWidth = 2.3;

      if (st.showDesk && expr !== "sleep" && st.motion === "idle") {
        let liftL = 0;
        let liftR = 0;
        if (st.realTimeTapMode) {
          // Rest poised up (-6px), slam down (+5px) on real keystrokes!
          liftL = (st.leftPawTap || 0) > 0.05 ? -5 * (st.leftPawTap || 0) : 5;
          liftR = (st.rightPawTap || 0) > 0.05 ? -5 * (st.rightPawTap || 0) : 5;
        } else {
          liftL = Math.abs(Math.sin(st.time * 24)) * 5;
          liftR = Math.abs(Math.cos(st.time * 24)) * 5;
        }
        ctx.beginPath();
        ctx.ellipse(13, -13 - liftL, 7.2, 5.2, 0.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(26, -12 - liftR, 7.2, 5.2, 0.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (st.motion === "drag" || isHappy) {
        const wave = Math.sin(st.time * 16) * 6;
        ctx.beginPath();
        ctx.ellipse(-26, -34 + wave, 7.5, 5.5, -0.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(26, -34 - wave, 7.5, 5.5, 0.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.ellipse(-13, -24, 6.8, 5.0, 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(13, -24, 6.8, 5.0, -0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // Dizzy stars
    if ((st.dizzyTimer || 0) > 0) {
      for (let i = 0; i < 3; i++) {
        const a = st.time * 5.5 + (i * Math.PI * 2) / 3;
        const sx = Math.cos(a) * 26;
        const sy = -94 + Math.sin(a) * 6;
        ctx.fillStyle = "#FFD32A";
        ctx.strokeStyle = "#B7791F";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(sx, sy, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    ctx.restore();

    if (st.showDesk && expr !== "sleep" && st.motion === "idle") {
      drawMiniLaptop(ctx, centerX, groundY, st);
    }
  }

  window.PetCatalog = {
    BUILTIN_CHARACTERS,
    THEME_PALETTES,
    getSpriteImage,
    drawCharacter
  };
})();

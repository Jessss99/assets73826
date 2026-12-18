/**
 * SillyTavern — Character Assets v2.0 (ST판)
 *
 * Marinara판 Character Assets v2.0을 다시 SillyTavern 확장으로 옮긴 버전.
 *  - 에셋 저장: ST 스프라이트 API (/api/sprites) — characters/<캐릭터명>/ca_assets 하위 폴더
 *  - 프롬프트 주입: 로어북 대신 setExtensionPrompt (+ generate_interceptor로 생성 직전 갱신)
 *  - RP/Convo: ST엔 모드가 없어 채팅별 모드 선택(기본값은 설정에서)
 *
 * 원래 설명(Marinara판):
 *
 * 기능:
 *  - 캐릭터별 이미지 에셋 업로드(파일/ZIP/드래그앤드롭/URL) → Marinara 스프라이트
 *    저장소의 전용 네임스페이스(ca--…)에 원본 파일명 그대로 저장
 *  - 캐릭터의 네이티브 표정 스프라이트(스프라이트 탭 업로드분)도 에셋 소스로 병합
 *    (얼굴 표정 우선, full_ 전신은 폴백)
 *  - RP/Convo 모드별 개별 토글 + 개별 프롬프트 (로어북 generationTriggerFilters로
 *    엔진 네이티브 모드 분리 — 모드 추정 불필요)
 *  - 기본 태그 형식은 {{img::kw}} (원본 ST 확장과 동일). AI가 형식을 살짝 틀려서
 *    [img:kw]나 <img:kw>로 출력해도 관용적으로 렌더링
 *  - 그룹챗 화자 자동 감지("이름:" 패턴), {{img::캐릭터명::키워드}} 명시 문법,
 *    한 카드 다인물(이름_감정 파일) 대응, 감정 동의어 매칭(happy↔joy 등)
 *  - React 안전 렌더러: 스트리밍 중 DOM 변경 금지, 옵저버 일시정지, 교체 직전 재검증
 *  - 인라인 이미지 클릭 확대(라이트박스), 최대 너비 조절, 스타일 즉시 전환
 *  - 커스텀 키워드 매핑(키워드 → 이미지 URL 직접 지정)
 *  - 프롬프트 프리셋 관리, 에셋 버전/링크, 갤러리, Smart Rename, 페르소나 에셋,
 *    WebP 변환, ZIP 입출력, 설정 서버 저장
 */
(function () {
  "use strict";

  /* ═══════════════════ ST 플랫폼 층 ═══════════════════ */
  var MODULE = "characterAssets";
  var INJECT_KEY = "character_assets";
  function ctx() {
    try { return SillyTavern.getContext(); } catch (e) { return null; }
  }
  function stHeaders(omitContentType) {
    var c = ctx();
    if (c && c.getRequestHeaders) return c.getRequestHeaders(omitContentType ? { omitContentType: true } : undefined);
    return omitContentType ? {} : { "Content-Type": "application/json" };
  }
  /* 파일/폴더 이름 정리 — 서버의 sanitize-filename과 같은 결과가 되도록 */
  function safeName(v) {
    var s = String(v == null ? "" : v)
      .replace(/[\/?<>\\:*|"\u0000-\u001f\u0080-\u009f]/g, "")
      .replace(/^\.+$/, "")
      .replace(/[. ]+$/, "");
    return s.slice(0, 200);
  }
  function stChars() {
    var c = ctx();
    return (c && Array.isArray(c.characters)) ? c.characters : [];
  }
  function charByAvatar(avatar) {
    var list = stChars();
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].avatar === avatar) return list[i];
    return null;
  }
  var stGenerating = false;

  /* 실리태번은 폰에서 <html>에 transform을 걸고 높이를 0으로 둔다.
     그러면 position:fixed 요소가 높이 0 상자를 기준으로 잡혀 화면 밖으로 밀려나므로,
     화면 크기를 직접 지정한 받침 상자(#mca-root) 안에 띄운다. */
  function uiRoot() {
    var r = document.getElementById("mca-root");
    if (!r) {
      r = document.createElement("div");
      r.id = "mca-root";
      document.body.appendChild(r);
    }
    return r;
  }

  /* ═══════════════════ 상수 ═══════════════════ */
  var OWNER_PREFIX = "ca--";
  var PERSONA_OWNER = "ca--persona-shared";
  var ALLOWED_EXT = ["png", "webp", "gif", "jpg", "jpeg", "avif"];
  // 태그 3형식: {{img::kw}}(+img_rand/img_resolve) / [img:kw] / <img:kw>
  var IMG_TOKEN_RE = /\{\{(img|img_rand|img_resolve)::([^{}\n]+?)\}\}|\[(img|img_rand):([^\]\n]+?)\]|<img:([^>\s][^>\n]*?)>/gi;
  var IMG_TOKEN_HINT = /\{\{img|\[img|<img:/i;

  var DEFAULT_IMAGE_PROMPT = [
    "### Prompt Instruction for Image Tag Insertion (Custom Format Version)",
    "",
    "When processing the text, insert up to 2 internal image tags per response, placed between paragraphs (i.e., after a full paragraph has ended). Follow these guidelines precisely:",
    "",
    "1. Tag Format:",
    "   Always use the format `{{img::keyword.extension}}` — this is a custom tag format used specifically for internal assets.",
    "   - You must include the correct file extension (e.g., `.jpg`, `.png`, `.webp`, etc.) as part of the filename.",
    "   - For a specific character in a group scene: `{{img::CharacterName::keyword.extension}}`",
    "   - Do NOT use standard HTML tags like `<img src=\"...\">` — those are reserved for external images.",
    "   - Example (correct): `{{img::steampunk_city.jpg}}`",
    "   - Incorrect: `<img src=\"steampunk_city.jpg\">`",
    "",
    "2. Placement Limitation:",
    "   - Insert no more than 2 image tags per response.",
    "   - Insert only if the image enhances the reader's understanding, mood, or emotional tone of the paragraph.",
    "   - Each tag must be placed after a full paragraph ends, not mid-sentence.",
    "",
    "3. Context Matching:",
    "   Evaluate the content of each paragraph.",
    "   If a keyword from the list clearly matches the subject, tone, or setting, insert the corresponding image tag after that paragraph.",
    "   - If no keyword fits the context, skip insertion.",
    "",
    "4. Avoiding Repetition:",
    "   - Do not repeat the same keyword multiple times across recent responses.",
    "   - Rotate and diversify your choices whenever possible.",
    "",
    "5. Syntax Handling:",
    "   Only use `{{img::filename.ext}}` format for internal images.",
    "   External images (e.g., from `https://` URLs) must continue to use `<img src=\"...\">`.",
    "",
    "6. Keyword List:",
    "The available keywords are: `{{img_keywords_grouped}}`",
    "(Full list with extensions: `{{img_keywords_autogen}}`)",
    "- Use only the exact filenames and extensions from the list.",
    "- Do not guess, invent, or modify extensions or filenames.",
  ].join("\n");

  var DEFAULT_CONVO_PROMPT = [
    "### Prompt Instruction for Image Tag Insertion (Conversation Mode — RARE)",
    "",
    "You may occasionally insert ONE internal image tag, using the EXACT format `{{img::keyword.extension}}` on its own line.",
    "",
    "- For a specific character: `{{img::CharacterName::keyword.extension}}`",
    "- Frequency rule: include a tag only when the moment clearly benefits from it — at most once every few responses, never more than one per response.",
    "- The keyword MUST be copied verbatim from the list below, including the file extension.",
    "- Do NOT invent, translate, or modify keywords. Do NOT use HTML <img> tags for internal assets.",
    "",
    "Valid keywords: `{{img_keywords_autogen}}`",
  ].join("\n");

  var DEFAULT_PRESETS = [
    { name: "기본 (RP)", prompt: DEFAULT_IMAGE_PROMPT },
    {
      name: "1:1 감정/표정형",
      prompt: [
        "### Character Asset Direction",
        "",
        "Use internal image tags to emphasize the character's emotional state in a 1:1 chat.",
        "",
        "- Insert at most 1 image tag per response.",
        "- Place it after a complete paragraph, never inside a sentence.",
        "- Prefer expressions, gestures, outfits, or close-up mood images.",
        "- Use only exact filenames from this list: {{img_keywords_autogen}}",
        "- Format: {{img::filename.ext}}",
        "- If no image clearly fits, do not insert a tag.",
      ].join("\n"),
    },
    {
      name: "시뮬레이션/장소·아이템형",
      prompt: [
        "### Simulation Asset Direction",
        "",
        "Use internal image tags as scene, location, item, UI, or event illustrations for simulation-style play.",
        "",
        "- Insert up to 2 image tags per response when they clarify the scene or state change.",
        "- Place each tag after a full paragraph.",
        "- Prioritize locations, important items, maps, status screens, CGs, and major event images.",
        "- Use only exact filenames from this list: {{img_keywords_autogen}}",
        "- Format: {{img::filename.ext}}",
        "- If no image is relevant, skip image insertion.",
      ].join("\n"),
    },
  ];

  var RENDER_STYLES = [
    { id: "default", name: "기본" },
    { id: "border", name: "테두리" },
    { id: "clean", name: "투명 배경" },
    { id: "shadow", name: "그림자" },
    { id: "polaroid", name: "폴라로이드" },
    { id: "cinema", name: "시네마틱" },
    { id: "floatl", name: "왼쪽 플로팅" },
    { id: "floatr", name: "오른쪽 플로팅" },
    { id: "vignette", name: "비네팅" },
  ];

  /* ═══════════════════ 설정 ═══════════════════ */
  var LS_KEY = "st_character_assets_v2";

  function freshSettings() {
    return {
      enabled: true,
      // 모드별 프롬프트 주입 (엔진 네이티브 generationTriggerFilters로 분리)
      enabledRoleplay: true,
      enabledConversation: true,
      renderer: {
        enabled: true,
        lazy: true,
        randomAsset: false,
        styleId: "default",
        maxWidth: 340,     // 인라인 이미지 최대 너비(px)
        lightbox: true,    // 클릭 시 확대
      },
      useNativeSprites: true, // 캐릭터의 표정 스프라이트도 에셋 소스로 사용
      convertToWebp: false,
      confirmOverwrite: true,
      imagePrompt: DEFAULT_IMAGE_PROMPT,   // RP(및 기타 모드)용
      convoPrompt: DEFAULT_CONVO_PROMPT,   // Convo 전용 (빈도 낮음)
      customKeywords: {},                  // 키워드 → 이미지 URL 직접 매핑
      presets: DEFAULT_PRESETS.map(function (p) {
        return { id: uid(), name: p.name, prompt: p.prompt };
      }),
      currentPresetId: null,
      perChar: {},   // charId → { enabled, manualKeywords, disabledAssets[], linkedCharacter, activeAssetPreset, assetPresets[] }
      // ST판 전용
      defaultMode: "rp",          // 채팅별 모드가 정해지지 않았을 때 쓸 모드 (rp | convo)
      injectPosition: "in_chat",  // in_chat(채팅 깊이) | in_prompt(캐릭터 설명 뒤)
      injectDepth: 1,
      injectRole: 0,              // 0 system, 1 user, 2 assistant
    };
  }

  function uid() {
    return "ca-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  }

  var settings = freshSettings();
  try {
    var rawLs = localStorage.getItem(LS_KEY);
    if (rawLs) deepMergeSettings(JSON.parse(rawLs));
  } catch (e) {}
  normalizeSettings();

  function deepMergeSettings(src) {
    if (!src || typeof src !== "object") return;
    Object.keys(src).forEach(function (k) {
      if (k === "renderer" && src.renderer && typeof src.renderer === "object") {
        Object.assign(settings.renderer, src.renderer);
      } else if (k === "perChar" && src.perChar && typeof src.perChar === "object") {
        Object.keys(src.perChar).forEach(function (cid) {
          settings.perChar[cid] = Object.assign(settings.perChar[cid] || {}, src.perChar[cid]);
        });
      } else if (k === "entryMap" && src.entryMap && typeof src.entryMap === "object") {
        Object.assign(settings.entryMap, src.entryMap);
      } else {
        settings[k] = src[k];
      }
    });
  }

  function normalizeSettings() {
    if (!Array.isArray(settings.presets) || settings.presets.length === 0) {
      settings.presets = DEFAULT_PRESETS.map(function (p) {
        return { id: uid(), name: p.name, prompt: p.prompt };
      });
    }
    // 기본 프리셋이 지워졌다면 다시 추가하지는 않음(사용자 의사 존중), 선택만 보정
    var cur = settings.presets.some(function (p) { return p.id === settings.currentPresetId; });
    if (!cur) settings.currentPresetId = settings.presets[0].id;
    if (!settings.imagePrompt) settings.imagePrompt = settings.presets[0].prompt;
    if (!settings.convoPrompt) settings.convoPrompt = DEFAULT_CONVO_PROMPT;
    if (settings.enabledRoleplay === undefined) settings.enabledRoleplay = true;
    if (settings.enabledConversation === undefined) settings.enabledConversation = true;
    if (settings.useNativeSprites === undefined) settings.useNativeSprites = true;
    if (!settings.customKeywords || typeof settings.customKeywords !== "object") settings.customKeywords = {};
    var r = settings.renderer;
    if (!r.maxWidth || typeof r.maxWidth !== "number") r.maxWidth = 340;
    if (r.lightbox === undefined) r.lightbox = true;
    if (settings.defaultMode !== "convo") settings.defaultMode = "rp";
    if (settings.injectPosition !== "in_prompt") settings.injectPosition = "in_chat";
    if (typeof settings.injectDepth !== "number" || settings.injectDepth < 0) settings.injectDepth = 1;
    if ([0, 1, 2].indexOf(settings.injectRole) === -1) settings.injectRole = 0;
    delete settings.lorebookId;
    delete settings.entryMap;
  }

  /* 설정은 ST의 extension_settings(서버 settings.json)에 저장, localStorage는 백업 */
  function saveSettings() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch (e) {}
    var c = ctx();
    if (!c || !c.extensionSettings) return;
    c.extensionSettings[MODULE] = settings;
    if (c.saveSettingsDebounced) c.saveSettingsDebounced();
  }

  function loadFromServer() {
    var c = ctx();
    var v = c && c.extensionSettings ? c.extensionSettings[MODULE] : null;
    if (v && typeof v === "object") {
      deepMergeSettings(v);
      normalizeSettings();
    }
    saveSettings();
    return Promise.resolve();
  }

  function charCfg(charId) {
    if (!settings.perChar[charId]) {
      settings.perChar[charId] = {
        enabled: true,
        manualKeywords: "",
        disabledAssets: [],
        linkedCharacter: "",
        activeAssetPreset: "",
        assetPresets: [],
      };
    }
    var c = settings.perChar[charId];
    if (!Array.isArray(c.disabledAssets)) c.disabledAssets = [];
    if (!Array.isArray(c.assetPresets)) c.assetPresets = [];
    return c;
  }

  /* ═══════════════════ 공통 유틸 ═══════════════════ */
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function toast(msg, kind) {
    var t = el("div", "mca-toast" + (kind === "err" ? " mca-toast-err" : ""), msg);
    uiRoot().appendChild(t);
    setTimeout(function () { t.classList.add("mca-show"); }, 10);
    setTimeout(function () {
      t.classList.remove("mca-show");
      setTimeout(function () { t.remove(); }, 400);
    }, kind === "err" ? 5200 : 3000);
  }

  function jfetch(url, opts) {
    return fetch(url, opts).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (t) {
          throw new Error(url + " → " + r.status + " " + t.slice(0, 180));
        });
      }
      var ct = r.headers.get("content-type") || "";
      return ct.indexOf("json") !== -1 ? r.json() : r.text();
    });
  }

  function jsonBody(obj) {
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) };
  }

  function parseMaybeJson(v, fallback) {
    if (v == null) return fallback;
    if (typeof v === "object") return v;
    try { return JSON.parse(v); } catch (e) { return fallback; }
  }

  /* 서버의 normalizeSpriteExpressionLabel 미러 (파일명 예측용) */
  function normalizeExpression(raw) {
    var s = String(raw || "").normalize("NFKC").trim().toLowerCase();
    s = s.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_");
    s = s.replace(/[\s,;]+/g, "_");
    s = s.replace(/[^\p{L}\p{N}._-]+/gu, "_");
    s = s.replace(/_+/g, "_");
    s = s.replace(/^[.\s_-]+|[.\s_-]+$/g, "");
    if (/^full[_\s-]+/i.test(String(raw || ""))) return s; // full_ 프리픽스는 서버가 유지
    return s.replace(/^full[_\s-]+/i, "").replace(/^[.\s_-]+|[.\s_-]+$/g, "");
  }

  function extractBaseKeyword(fileName) {
    var lastDot = fileName.lastIndexOf(".");
    var stem = lastDot > 0 ? fileName.substring(0, lastDot) : fileName;
    var m = stem.match(/^(.+?)(?:[_.\-]\d+)$/);
    return m ? m[1] : stem;
  }

  function extOf(name) {
    var m = String(name).toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : "";
  }

  function normKey(v) {
    return String(v || "").trim().toLowerCase();
  }

  /* ═══════════════════ 캐릭터 / 채팅 정보 ═══════════════════ */
  var chatInfoCache = { chatId: null, characterIds: [], names: {}, at: 0 };

  function activeChatId() {
    var c = ctx();
    try { return (c && c.getCurrentChatId && c.getCurrentChatId()) || null; } catch (e) { return null; }
  }

  /* row: {id(아바타 파일명), name} 또는 ST 캐릭터 객체 */
  function charNameOf(row) {
    if (!row) return "?";
    if (typeof row.name === "string" && row.name.trim()) return row.name.trim();
    return row.id || row.avatar || "?";
  }

  /* ST: 캐릭터 id = 아바타 파일명(avatar). 그룹이면 멤버 전원. */
  function fetchChatInfo(force) {
    var c = ctx();
    var cid = activeChatId();
    if (!c || !cid) return Promise.resolve(null);
    var ids = [];
    if (c.groupId) {
      var g = (c.groups || []).find(function (x) { return x && x.id === c.groupId; });
      var disabled = (g && Array.isArray(g.disabled_members)) ? g.disabled_members : [];
      ids = ((g && g.members) || []).filter(function (a) { return disabled.indexOf(a) === -1 && charByAvatar(a); });
    } else if (c.characterId !== undefined && c.characterId !== null && c.characters[c.characterId]) {
      ids = [c.characters[c.characterId].avatar];
    }
    var names = chatInfoCache.names || {};
    ids.forEach(function (id) { var ch = charByAvatar(id); names[id] = ch ? ch.name : id; });
    chatInfoCache = { chatId: cid, characterIds: ids.slice(), names: names, at: Date.now() };
    return Promise.resolve(chatInfoCache);
  }

  /* ═══════════════════ 에셋 저장소 (스프라이트 API) ═══════════════════ */
  function presetSlug(name) {
    return normalizeExpression(name).replace(/\./g, "_");
  }

  function ownerFolderFor(charId) {
    var cfg = charCfg(charId);
    var base = cfg.linkedCharacter && cfg.linkedCharacter !== charId ? cfg.linkedCharacter : charId;
    var owner = OWNER_PREFIX + base;
    if (cfg.activeAssetPreset) owner += "--v-" + presetSlug(cfg.activeAssetPreset);
    return owner;
  }

  /* owner 키 → ST 스프라이트 폴더 ("이름" 또는 "이름/하위폴더")
     - PERSONA_OWNER        → ca_persona_assets
     - ca--<avatar>[--v-x]  → <캐릭터명>/ca_assets[_v_x]
     - <avatar>(네이티브)    → 표정 스프라이트 폴더 (Expressions 폴더 지정 반영) */
  function ownerToFolder(owner) {
    if (owner === PERSONA_OWNER) return "ca_persona_assets";
    if (owner.indexOf(OWNER_PREFIX) === 0) {
      var rest = owner.slice(OWNER_PREFIX.length);
      var slug = "";
      var vi = rest.lastIndexOf("--v-");
      if (vi !== -1) { slug = rest.slice(vi + 4); rest = rest.slice(0, vi); }
      var ch = charByAvatar(rest);
      var base = safeName(ch ? ch.name : rest.replace(/\.[a-z0-9]+$/i, "")) || "unknown";
      return base + "/" + (slug ? safeName("ca_assets_v_" + slug) : "ca_assets");
    }
    var ch2 = charByAvatar(owner);
    var folder = ch2 ? ch2.name : owner.replace(/\.[a-z0-9]+$/i, "");
    try {
      var ov = (ctx().extensionSettings.expressionOverrides || []).find(function (e) { return e && e.name === owner; });
      if (ov && ov.path) folder = ov.path;
    } catch (e) {}
    return folder.split("/").map(safeName).filter(Boolean).slice(0, 2).join("/");
  }

  function folderUrl(folder, file) {
    return "/characters/" + folder.split("/").map(encodeURIComponent).join("/") + "/" + encodeURIComponent(file);
  }

  function listAssets(owner) {
    var folder = ownerToFolder(owner);
    if (!folder) return Promise.resolve([]);
    return fetch("/api/sprites/get?name=" + encodeURIComponent(folder), { headers: stHeaders(), cache: "no-cache" })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (list) {
        return (Array.isArray(list) ? list : []).map(function (it) {
          var raw = String((it && it.path) || "");
          var q = raw.indexOf("?");
          var query = q !== -1 ? raw.slice(q) : "";
          var pathOnly = q !== -1 ? raw.slice(0, q) : raw;
          var file = pathOnly.slice(pathOnly.lastIndexOf("/") + 1);
          var stem = file.lastIndexOf(".") > 0 ? file.slice(0, file.lastIndexOf(".")) : file;
          return { filename: file, expression: stem, url: folderUrl(folder, file) + query };
        }).filter(function (a) {
          return a.filename && ALLOWED_EXT.indexOf(extOf(a.filename)) !== -1;
        });
      }).catch(function () { return []; });
  }

  function deleteAsset(owner, expression) {
    return fetch("/api/sprites/delete", {
      method: "POST",
      headers: stHeaders(),
      body: JSON.stringify({ name: ownerToFolder(owner), label: expression, spriteName: expression }),
    }).then(function (r) { if (!r.ok) throw new Error("삭제 실패 (" + r.status + ")"); });
  }

  var MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };

  function uploadAsset(owner, expression, dataUrl) {
    return fetch(dataUrl).then(function (r) { return r.blob(); }).then(function (blob) {
      var ext = MIME_EXT[blob.type] || "png";
      var fd = new FormData();
      fd.append("name", ownerToFolder(owner));
      fd.append("label", expression);
      fd.append("spriteName", expression);
      fd.append("avatar", new File([blob], expression + "." + ext, { type: blob.type || "image/png" }));
      return fetch("/api/sprites/upload", { method: "POST", headers: stHeaders(true), body: fd, cache: "no-cache" });
    }).then(function (r) {
      if (!r.ok) throw new Error("업로드 실패 (" + r.status + ")");
      return r.json().catch(function () { return {}; });
    });
  }

  /* ═══════════════════ 키워드 생성 ═══════════════════ */
  /** 캐릭터의 네이티브 표정 스프라이트 (스프라이트 탭에서 올린 것) */
  function listNativeSprites(charId) {
    if (!settings.useNativeSprites) return Promise.resolve([]);
    return listAssets(charId).then(function (list) {
      return list.map(function (a) { a.native = true; return a; });
    });
  }

  /** 전용 에셋(ca--) + 네이티브 스프라이트 병합 (같은 파일명이면 전용 에셋 우선) */
  function combinedAssetsOf(charId) {
    return Promise.all([
      listAssets(ownerFolderFor(charId)),
      listNativeSprites(charId),
    ]).then(function (rs) {
      var seen = {};
      var out = [];
      rs[0].forEach(function (a) { seen[normKey(a.filename)] = 1; out.push(a); });
      rs[1].forEach(function (a) {
        if (!seen[normKey(a.filename)]) { seen[normKey(a.filename)] = 1; out.push(a); }
      });
      return out;
    });
  }

  function activeAssetsOf(charId) {
    var cfg = charCfg(charId);
    var disabled = {};
    cfg.disabledAssets.forEach(function (f) { disabled[normKey(f)] = 1; });
    return combinedAssetsOf(charId).then(function (assets) {
      return assets.filter(function (a) { return !disabled[normKey(a.filename)]; });
    });
  }

  function buildKeywordStrings(assets) {
    var isRandom = !!settings.renderer.randomAsset;
    var fileNames = [];
    var baseSet = {};
    var groupMap = {};
    assets.forEach(function (a) {
      var fn = a.filename;
      fileNames.push(fn);
      var base = extractBaseKeyword(fn);
      baseSet[base] = 1;
      var stem = fn.lastIndexOf(".") > 0 ? fn.substring(0, fn.lastIndexOf(".")) : fn;
      if (!groupMap[base]) groupMap[base] = [];
      if (base !== stem) {
        var suffix = stem.substring(base.length).replace(/^[_.\-]/, "");
        if (suffix && groupMap[base].indexOf(suffix) === -1) groupMap[base].push(suffix);
      }
    });
    fileNames.sort();
    var autogen = isRandom ? Object.keys(baseSet).sort().join(", ") : fileNames.join(", ");
    var grouped = Object.keys(groupMap).sort().map(function (base) {
      var sfx = groupMap[base];
      if (sfx.length === 0) return base;
      sfx.sort(function (a, b) {
        var na = parseInt(a, 10), nb = parseInt(b, 10);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return a.localeCompare(b);
      });
      return base + "_[" + sfx.join(", ") + "]";
    }).join(", ");
    return { autogen: autogen, grouped: grouped, count: assets.length };
  }

  /* ═══════════════════ 프롬프트 컴파일 + 주입 (setExtensionPrompt) ═══════════════════ */
  function compilePrompt(charId, kw, mode) {
    var cfg = charCfg(charId);
    var text = mode === "convo"
      ? (settings.convoPrompt || DEFAULT_CONVO_PROMPT)
      : (settings.imagePrompt || DEFAULT_IMAGE_PROMPT);
    text = text.replace(/\{\{img_inprompt\}\}/g, "");
    text = text.replace(/\{\{img_keywords_autogen\}\}/g, kw.autogen);
    text = text.replace(/\{\{img_keywords_grouped\}\}/g, kw.grouped);
    text = text.replace(/\{\{img_keywords\}\}/g, cfg.manualKeywords || kw.autogen);
    text = text.replace(/\{\{charkey\}\}/g, ownerFolderFor(charId));
    text = text.replace(/\{\{img_count\}\}/g, String(kw.count));
    return text;
  }

  /* 채팅별 모드 — ST엔 RP/Convo 구분이 없어 채팅 메타데이터에 저장 */
  function chatMode() {
    var c = ctx();
    var m = c && c.chatMetadata ? c.chatMetadata.characterAssetsMode : null;
    return (m === "rp" || m === "convo") ? m : settings.defaultMode;
  }
  function chatModeRaw() {
    var c = ctx();
    var m = c && c.chatMetadata ? c.chatMetadata.characterAssetsMode : null;
    return (m === "rp" || m === "convo") ? m : "";
  }
  function setChatMode(m) {
    var c = ctx();
    if (!c || !c.chatMetadata || !activeChatId()) return;
    if (m) c.chatMetadata.characterAssetsMode = m;
    else delete c.chatMetadata.characterAssetsMode;
    if (c.saveMetadataDebounced) c.saveMetadataDebounced();
    else if (c.saveMetadata) c.saveMetadata();
    applyInjection();
  }

  var promptCache = {};   // charId → { rp, convo, has }
  var injectedFor = null; // 마지막으로 주입을 계산한 채팅 id
  var injectDirty = true;

  function clearInjection() {
    var c = ctx();
    if (c && c.setExtensionPrompt) c.setExtensionPrompt(INJECT_KEY, "", 0, 0, false, 0);
  }

  function applyInjection() {
    var c = ctx();
    if (!c || !c.setExtensionPrompt) return;
    if (!settings.enabled) { clearInjection(); return; }
    var mode = chatMode();
    if (mode === "convo" ? settings.enabledConversation === false : settings.enabledRoleplay === false) {
      clearInjection();
      return;
    }
    var ids = chatInfoCache && chatInfoCache.chatId === activeChatId() ? chatInfoCache.characterIds : [];
    var parts = [];
    ids.forEach(function (id) {
      var pc = promptCache[id];
      if (pc && pc.has) parts.push(mode === "convo" ? pc.convo : pc.rp);
    });
    var text = parts.join("\n\n").trim();
    var pos = settings.injectPosition === "in_prompt" ? 0 : 1;
    c.setExtensionPrompt(INJECT_KEY, text, pos, settings.injectDepth || 0, false, settings.injectRole || 0);
  }

  function syncCharEntry(charId) {
    var cfg = charCfg(charId);
    return activeAssetsOf(charId).then(function (assets) {
      var kw = buildKeywordStrings(assets);
      promptCache[charId] = {
        has: cfg.enabled && kw.count > 0,
        rp: compilePrompt(charId, kw, "rp"),
        convo: compilePrompt(charId, kw, "convo"),
      };
      applyInjection();
    });
  }

  function syncChatEntries() {
    return fetchChatInfo(true).then(function (info) {
      injectedFor = activeChatId();
      injectDirty = false;
      if (!info || info.characterIds.length === 0) { clearInjection(); return; }
      return info.characterIds.reduce(function (p, id) {
        return p.then(function () { return syncCharEntry(id); });
      }, Promise.resolve()).then(applyInjection);
    });
  }

  /* generate_interceptor — 프롬프트를 만들기 직전에 주입 내용을 최신으로 */
  globalThis.characterAssetsInterceptor = function () {
    try {
      if (!settings.enabled) { clearInjection(); return Promise.resolve(); }
      var cid = activeChatId();
      if (injectDirty || cid !== injectedFor || (chatInfoCache.at && Date.now() - chatInfoCache.at > 60000)) {
        return syncChatEntries().catch(function () {});
      }
      return fetchChatInfo(true).then(applyInjection).catch(function () {});
    } catch (e) { return Promise.resolve(); }
  };

  /* ═══════════════════ 내장 렌더러 ═══════════════════ */
  var renderCache = {
    byChar: {},      // charId → { map, full, groups }
    merged: null,    // 전 캐릭터 병합 맵
    persona: null,   // 페르소나(공용) 맵
    custom: {},      // 커스텀 키워드 매핑
    nameToId: {},    // 캐릭터명(소문자) → charId (화자 감지용)
    at: 0,
    chatId: null,
    dirty: true,
  };

  function markRenderDirty() { renderCache.dirty = true; }

  /* 감정 동의어 — AI가 목록에 없는 유사 단어를 쓴 경우의 폴백 매칭 */
  var EMOTION_SYNONYMS = {
    happy: ["happy", "happiness", "joy", "joyful", "glad", "smile", "smiling", "cheerful", "delighted", "기쁨", "행복", "웃음"],
    sad: ["sad", "sadness", "unhappy", "sorrow", "sorrowful", "depressed", "gloomy", "crying", "tears", "슬픔", "우울"],
    angry: ["angry", "anger", "mad", "rage", "furious", "annoyed", "irritated", "분노", "화남"],
    surprised: ["surprised", "surprise", "shock", "shocked", "astonished", "amazed", "놀람", "충격"],
    scared: ["scared", "fear", "afraid", "fright", "frightened", "terrified", "nervous", "두려움", "공포", "무서움"],
    embarrassed: ["embarrassed", "embarrassment", "blush", "blushing", "shy", "bashful", "flustered", "부끄러움", "당황", "수줍음"],
    love: ["love", "loving", "affection", "adoration", "adoring", "fond", "사랑", "애정"],
    neutral: ["neutral", "normal", "default", "calm", "plain", "중립", "평범", "기본"],
    thinking: ["thinking", "thought", "pensive", "pondering", "curious", "생각", "고민"],
    laughing: ["laughing", "laugh", "laughter", "amused", "giggling", "폭소"],
    worried: ["worried", "worry", "anxious", "concerned", "uneasy", "걱정", "불안"],
    disgusted: ["disgusted", "disgust", "revolted", "혐오", "역겨움"],
    confused: ["confused", "confusion", "puzzled", "perplexed", "혼란", "당혹"],
    excited: ["excited", "excitement", "thrilled", "eager", "흥분", "신남"],
    smug: ["smug", "smirk", "smirking", "proud", "confident", "거만", "득의"],
  };
  var _emotionLookup = null;
  function canonEmotion(word) {
    if (!word) return null;
    if (!_emotionLookup) {
      _emotionLookup = {};
      Object.keys(EMOTION_SYNONYMS).forEach(function (canon) {
        EMOTION_SYNONYMS[canon].forEach(function (syn) { _emotionLookup[syn] = canon; });
      });
    }
    return _emotionLookup[String(word).toLowerCase().trim()] || null;
  }

  function newCharMap() { return { map: {}, full: {}, groups: {} }; }

  /**
   * 파일 하나를 캐릭터 맵에 등록.
   * 얼굴 표정이 전신(full_)보다 우선하도록: 대표 키에 전신이 먼저 등록됐다면
   * 나중에 온 얼굴이 덮어쓴다. (인라인 에셋 확장의 얼굴 우선 로직)
   */
  function registerAsset(cm, filename, url) {
    var bare = normKey(filename);
    var stem = bare.replace(/\.[^.]+$/, "");
    var isFull = /^(full|half|body)[_-]/.test(stem);
    var noPrefix = stem.replace(/^(full|face|half|body|portrait|head)[_-]/, "");
    var noVariant = noPrefix.replace(/[-_.]\d+$/, "");

    function put(key) {
      if (!key) return;
      if (!(key in cm.map)) {
        cm.map[key] = url;
        if (isFull) cm.full[key] = 1;
      } else if (!isFull && cm.full[key]) {
        cm.map[key] = url;
        delete cm.full[key];
      }
    }

    // 정확한 파일명(확장자 포함)은 명시 지정용 — 항상 자기 자신
    if (!(bare in cm.map)) cm.map[bare] = url;
    put(stem);
    put(noPrefix);
    put(noVariant);

    if (!cm.groups[noVariant]) cm.groups[noVariant] = [];
    cm.groups[noVariant].push(url);
  }

  function refreshRenderCache() {
    var cid = activeChatId();
    renderCache.dirty = false;
    renderCache.chatId = cid;
    renderCache.at = Date.now();
    var byChar = {};
    var nameToId = {};
    return fetchChatInfo(false).then(function (info) {
      var ids = info ? info.characterIds : [];
      ids.forEach(function (id) {
        var nm = normKey((info && info.names[id]) || "");
        if (!nm) return;
        nameToId[nm] = id;
        var compact = nm.replace(/\s+/g, "");
        if (!(compact in nameToId)) nameToId[compact] = id;
        var first = nm.split(/\s+/)[0];
        if (first && first.length >= 2 && !(first in nameToId)) nameToId[first] = id;
      });
      return Promise.all(ids.map(function (charId) {
        var cfg = charCfg(charId);
        var disabled = {};
        cfg.disabledAssets.forEach(function (f) { disabled[normKey(f)] = 1; });
        var cm = newCharMap();
        byChar[charId] = cm;
        return Promise.all([
          listAssets(ownerFolderFor(charId)),
          settings.useNativeSprites ? listAssets(charId) : Promise.resolve([]),
        ]).then(function (rs) {
          rs[0].concat(rs[1]).forEach(function (a) {
            if (disabled[normKey(a.filename)]) return;
            registerAsset(cm, a.filename, a.url);
          });
        });
      }));
    }).then(function () {
      return listAssets(PERSONA_OWNER);
    }).then(function (assets) {
      var persona = newCharMap();
      assets.forEach(function (a) { registerAsset(persona, a.filename, a.url); });
      var custom = {};
      Object.keys(settings.customKeywords || {}).forEach(function (k) {
        var u = settings.customKeywords[k];
        if (u) custom[normKey(k)] = u;
      });
      var merged = newCharMap();
      Object.keys(byChar).forEach(function (id) {
        var cm = byChar[id];
        Object.keys(cm.map).forEach(function (k) {
          if (!(k in merged.map)) {
            merged.map[k] = cm.map[k];
            if (cm.full[k]) merged.full[k] = 1;
          }
        });
        Object.keys(cm.groups).forEach(function (g) {
          if (!merged.groups[g]) merged.groups[g] = [];
          merged.groups[g] = merged.groups[g].concat(cm.groups[g]);
        });
      });
      renderCache.byChar = byChar;
      renderCache.merged = merged;
      renderCache.persona = persona;
      renderCache.custom = custom;
      renderCache.nameToId = nameToId;
    }).catch(function () {});
  }

  function hashStr(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h;
  }

  /** 맵 하나 안에서 키워드 해석 (변형·접두사·동의어 폴백 포함) */
  function resolveInMap(cm, name, seed, wantRand) {
    if (!cm) return null;
    var kw = normKey(name).replace(/^[_\-\s]+/, "");
    if (!kw) return null;
    var stem = kw.replace(/\.[^.]+$/, "");
    if (wantRand) {
      var g = cm.groups[stem];
      if (g && g.length > 0) return g[seed % g.length];
    }
    if (cm.map[kw]) return cm.map[kw];
    if (cm.map[stem]) return cm.map[stem];
    var noPrefix = stem.replace(/^(full|face|half|body|portrait|head)[_-]/, "");
    if (cm.map[noPrefix]) return cm.map[noPrefix];
    var base = noPrefix.replace(/[-_.]\d+$/, "");
    if (settings.renderer.randomAsset) {
      var g2 = cm.groups[base];
      if (g2 && g2.length > 0) return g2[seed % g2.length];
    }
    if (cm.map[base]) return cm.map[base];
    // 감정 동의어 폴백 (얼굴 우선)
    var canon = canonEmotion(base) || canonEmotion(noPrefix);
    if (canon) {
      var keys = Object.keys(cm.map);
      var faceHit = null, fullHit = null;
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf(".") !== -1) continue;
        var kb = k.replace(/^(full|face|half|body|portrait|head)[_-]/, "").replace(/[-_.]\d+$/, "");
        if (canonEmotion(kb) === canon) {
          if (cm.full[k]) { if (!fullHit) fullHit = cm.map[k]; }
          else if (!faceHit) faceHit = cm.map[k];
        }
      }
      if (faceHit) return faceHit;
      if (fullHit) return fullHit;
    }
    return null;
  }

  /** 한 카드 다인물: "이름::키워드"를 "이름_키워드" 파일명으로 해석 */
  function resolvePersonaFile(cm, personaName, kw, seed) {
    if (!cm || !personaName || !kw) return null;
    var nm = normKey(personaName);
    var base = normKey(kw).replace(/^[_\-\s]+/, "").replace(/\.[^.]+$/, "");
    if (!nm || !base) return null;
    var nameVars = [];
    function push(v) { if (v && nameVars.indexOf(v) === -1) nameVars.push(v); }
    push(nm.replace(/\s+/g, ""));
    push(nm.replace(/\s+/g, "_"));
    push(nm.replace(/\s+/g, "-"));
    push(nm.split(/\s+/)[0]);
    for (var i = 0; i < nameVars.length; i++) {
      var cands = [nameVars[i] + "_" + base, nameVars[i] + "-" + base, nameVars[i] + base];
      for (var c = 0; c < cands.length; c++) {
        var u = resolveInMap(cm, cands[c], seed, false);
        if (u) return u;
      }
    }
    return null;
  }

  function lookupCharIdByName(name) {
    if (!name) return null;
    var n = normKey(name);
    var m = renderCache.nameToId;
    return m[n] || m[n.replace(/\s+/g, "")] || m[n.replace(/\s+/g, "_")] || m[n.split(/\s+/)[0]] || null;
  }

  /**
   * 태그 직전의 "이름:" 화자를 찾아 캐릭터 ID 반환.
   * 한 메시지에 여러 캐릭터가 번갈아 말하는 그룹챗 대응.
   */
  function detectSpeakerBeforeTag(fullText, tagIndex) {
    if (!fullText || tagIndex <= 0) return null;
    var before = fullText.slice(0, tagIndex);
    var names = Object.keys(renderCache.nameToId);
    if (names.length === 0) return null;
    var bestPos = -1, bestId = null;
    names.forEach(function (n) {
      if (!n || n.length < 2) return;
      var esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      var re = new RegExp("(^|[\\n\\r])\\s*" + esc + "\\s*[:：]", "gi");
      var m, lastIdx = -1;
      while ((m = re.exec(before)) !== null) lastIdx = m.index;
      if (lastIdx > bestPos) { bestPos = lastIdx; bestId = renderCache.nameToId[n]; }
    });
    return bestId;
  }

  /** 태그 → URL 최종 해석. rawName은 "키워드" 또는 "캐릭터명::키워드" */
  function resolveToken(kind, rawName, seed, speakerCharId) {
    var wantRand = kind === "img_rand";
    var raw = String(rawName || "").trim();
    var charName = null, kw = raw;
    var ix = raw.indexOf("::");
    if (ix !== -1) {
      charName = raw.slice(0, ix).trim();
      kw = raw.slice(ix + 2).trim();
    }
    // 1) 커스텀 키워드 매핑 (최우선)
    var cu = renderCache.custom[normKey(kw)] || renderCache.custom[normKey(kw).replace(/\.[^.]+$/, "")];
    if (cu) return cu;
    // 2) 캐릭터 명시: 그 캐릭터에서만 (섞임 방지 — 다른 캐릭터로 대체하지 않음)
    if (charName) {
      var cid = lookupCharIdByName(charName);
      if (cid && renderCache.byChar[cid]) {
        var u = resolveInMap(renderCache.byChar[cid], kw, seed, wantRand);
        if (u) return u;
        var up = resolvePersonaFile(renderCache.byChar[cid], charName, kw, seed);
        if (up) return up;
        return null;
      }
      // 캐릭터 ID로 안 잡힘 → 한 카드 다인물: "이름_키워드" 파일 탐색
      var ids = Object.keys(renderCache.byChar);
      for (var i = 0; i < ids.length; i++) {
        var pf = resolvePersonaFile(renderCache.byChar[ids[i]], charName, kw, seed);
        if (pf) return pf;
      }
      return resolvePersonaFile(renderCache.merged, charName, kw, seed);
    }
    // 3) 화자 자동 감지 → 그 캐릭터 우선
    if (speakerCharId && renderCache.byChar[speakerCharId]) {
      var u2 = resolveInMap(renderCache.byChar[speakerCharId], kw, seed, wantRand);
      if (u2) return u2;
    }
    // 4) 병합 맵 → 페르소나 폴백
    return resolveInMap(renderCache.merged, kw, seed, wantRand) ||
      resolveInMap(renderCache.persona, kw, seed, wantRand);
  }

  function isInsideEditable(node) {
    var p = node.parentElement;
    while (p) {
      var tag = p.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SCRIPT" || tag === "STYLE" || tag === "PRE" || tag === "CODE") return true;
      if (p.isContentEditable) return true;
      if (p.id === "mca-panel" || p.id === "mca-gallery" || p.id === "mca-lightbox") return true;
      p = p.parentElement;
    }
    return false;
  }

  /** 표시 스타일·최대 너비를 루트 속성/CSS 변수로 일괄 적용 → 이미 렌더된 이미지에도 즉시 반영 */
  function applyStyleVars() {
    var root = document.documentElement;
    root.setAttribute("data-mca-style", settings.renderer.styleId || "default");
    root.style.setProperty("--mca-max-w", (settings.renderer.maxWidth || 340) + "px");
  }

  function buildImgNode(url, name) {
    var wrap = el("span", "mca-asset");
    wrap.setAttribute("data-mca-kw", name);
    var frame = el("span", "mca-frame");
    var img = document.createElement("img");
    img.className = "mca-asset-img";
    img.src = url;
    img.alt = name;
    if (settings.renderer.lazy) img.loading = "lazy";
    img.onerror = function () { wrap.style.display = "none"; };
    if (settings.renderer.lightbox) {
      img.classList.add("mca-zoomable");
      img.addEventListener("click", function (e) {
        e.stopPropagation();
        openLightbox([{ url: img.src, filename: String(name) }], 0);
      });
    }
    frame.appendChild(img);
    frame.appendChild(el("span", "mca-caption", String(name).replace(/\.[^.]+$/, "").replace(/_/g, " ")));
    wrap.appendChild(frame);
    return wrap;
  }

  /* ── React 충돌 방지 인프라 ──
     1) 생성(스트리밍) 중에는 DOM을 절대 건드리지 않음
     2) 우리가 DOM을 바꾸는 동안 MutationObserver 일시 정지 (자기 변경 재스캔 방지)
     3) 교체 직전에 노드가 여전히 문서에 붙어 있고 내용이 그대로인지 재검증 */
  function isGenerating() {
    if (stGenerating) return true;
    try {
      var stop = document.getElementById("mes_stop");
      if (stop && stop.offsetParent !== null && getComputedStyle(stop).display !== "none") return true;
    } catch (e) {}
    return false;
  }

  function observeTarget() {
    return document.getElementById("chat") || document.body;
  }

  function withObserverPaused(fn) {
    var mo = mutationObserver;
    if (mo) { try { mo.disconnect(); } catch (e) {} }
    try {
      fn();
    } finally {
      if (mo) {
        try { mo.takeRecords(); } catch (e) {}
        try { mo.observe(observeTarget(), { childList: true, subtree: true, characterData: true }); } catch (e) {}
      }
    }
  }

  function renderPass() {
    if (!settings.enabled || !settings.renderer.enabled) return;
    var root = document.getElementById("chat");
    if (!root) return;
    if (isGenerating()) {
      // 생성 중엔 보류 — 완료 이벤트(generation-complete)와 주기 스캔이 다시 시도
      return;
    }
    if (renderCache.dirty || renderCache.chatId !== activeChatId() || Date.now() - renderCache.at > 60000) {
      refreshRenderCache().then(function () {
        var r2 = document.getElementById("chat");
        if (r2 && !isGenerating()) doRender(r2);
      });
      return;
    }
    doRender(root);
  }

  function doRender(root) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue || !IMG_TOKEN_HINT.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    var targets = [];
    var n;
    while ((n = walker.nextNode())) targets.push(n);
    if (targets.length === 0) return;

    withObserverPaused(function () {
      targets.forEach(function (textNode) {
        try {
          if (isInsideEditable(textNode)) return;
          if (!textNode.parentNode || !document.contains(textNode)) return;
          var text = textNode.nodeValue;
          IMG_TOKEN_RE.lastIndex = 0;
          if (!IMG_TOKEN_RE.test(text)) return;
          IMG_TOKEN_RE.lastIndex = 0;

          // 화자 감지용: 메시지 컨테이너 전체 텍스트에서 이 노드의 위치
          var msgEl = textNode.parentElement
            ? textNode.parentElement.closest('.mes_text, .mes')
            : null;
          var fullText = msgEl ? msgEl.textContent || "" : "";
          var nodeOffset = 0;
          if (fullText) {
            var fi = fullText.indexOf(text);
            if (fi >= 0) nodeOffset = fi;
          }

          var frag = document.createDocumentFragment();
          var last = 0;
          var replacedAny = false;
          var m;
          var tokenIdx = 0;
          while ((m = IMG_TOKEN_RE.exec(text))) {
            var kind = (m[1] || m[3] || "img").toLowerCase();
            var name = (m[2] != null ? m[2] : (m[4] != null ? m[4] : m[5]) || "").trim();
            var seed = hashStr(text + "#" + tokenIdx);
            tokenIdx++;
            var speakerId = null;
            if (fullText && name.indexOf("::") === -1) {
              speakerId = detectSpeakerBeforeTag(fullText, nodeOffset + m.index);
            }
            var url = resolveToken(kind, name, seed, speakerId);
            if (kind === "img_resolve") {
              frag.appendChild(document.createTextNode(text.slice(last, m.index) + (url || "")));
              last = m.index + m[0].length;
              replacedAny = true;
              continue;
            }
            if (!url) continue; // 미해석 태그는 원문 유지 (스프라이트 로드 후 재시도)
            frag.appendChild(document.createTextNode(text.slice(last, m.index)));
            frag.appendChild(buildImgNode(url, name));
            last = m.index + m[0].length;
            replacedAny = true;
          }
          if (!replacedAny) return;
          frag.appendChild(document.createTextNode(text.slice(last)));

          // 교체 직전 재검증 — 그 사이 React가 노드를 바꿨으면 건드리지 않음
          if (!textNode.parentNode || !document.contains(textNode)) return;
          if (textNode.nodeValue !== text) return;
          textNode.parentNode.replaceChild(frag, textNode);
        } catch (e) { /* 개별 노드 실패는 무시 — 페이지 보호 */ }
      });
    });
  }

  var renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    var run = function () {
      renderTimer = null;
      // React 렌더 사이클과 겹치지 않게 페인트 직전 타이밍으로 양보
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(function () { try { renderPass(); } catch (e) {} });
      } else {
        try { renderPass(); } catch (e) {}
      }
    };
    if (typeof requestIdleCallback === "function") {
      renderTimer = requestIdleCallback(run, { timeout: 400 });
    } else {
      renderTimer = setTimeout(run, 150);
    }
  }

  /* ═══════════════════ 업로드 파이프라인 ═══════════════════ */
  function fileToDataUrl(fileOrBlob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = reject;
      fr.readAsDataURL(fileOrBlob);
    });
  }

  function maybeConvertToWebp(blob, name) {
    var ext = extOf(name);
    if (!settings.convertToWebp || (ext !== "png" && ext !== "jpg" && ext !== "jpeg")) {
      return fileToDataUrl(blob).then(function (dataUrl) { return { dataUrl: dataUrl, ext: ext }; });
    }
    return new Promise(function (resolve) {
      var img = new Image();
      var revoke = URL.createObjectURL(blob);
      img.onload = function () {
        try {
          var canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          canvas.getContext("2d").drawImage(img, 0, 0);
          var out = canvas.toDataURL("image/webp", 0.9);
          URL.revokeObjectURL(revoke);
          if (out.indexOf("data:image/webp") === 0) resolve({ dataUrl: out, ext: "webp" });
          else fileToDataUrl(blob).then(function (d) { resolve({ dataUrl: d, ext: ext }); });
        } catch (e) {
          URL.revokeObjectURL(revoke);
          fileToDataUrl(blob).then(function (d) { resolve({ dataUrl: d, ext: ext }); });
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(revoke);
        fileToDataUrl(blob).then(function (d) { resolve({ dataUrl: d, ext: ext }); });
      };
      img.src = revoke;
    });
  }

  function uploadFiles(owner, files, opts) {
    opts = opts || {};
    var images = Array.prototype.filter.call(files, function (f) {
      return ALLOWED_EXT.indexOf(extOf(f.name)) !== -1;
    });
    if (images.length === 0) {
      toast("업로드할 이미지 파일이 없습니다. (png/webp/gif/jpg/avif)", "err");
      return Promise.resolve(0);
    }
    return listAssets(owner).then(function (existing) {
      var existingKeys = {};
      existing.forEach(function (a) {
        existingKeys[normKey(a.filename.replace(/\.[^.]+$/, ""))] = a.filename;
      });
      var overwrites = [];
      images.forEach(function (f) {
        var stem = normalizeExpression(f.name.replace(/\.[^.]+$/, ""));
        if (existingKeys[normKey(stem)]) overwrites.push(f.name);
      });
      if (settings.confirmOverwrite && overwrites.length > 0 && !opts.skipConfirm) {
        var ok = window.confirm("같은 이름의 에셋이 이미 있습니다:\n" + overwrites.slice(0, 10).join("\n") +
          (overwrites.length > 10 ? "\n… 외 " + (overwrites.length - 10) + "개" : "") + "\n\n덮어쓸까요?");
        if (!ok) return 0;
      }
      var done = 0;
      var failed = [];
      return images.reduce(function (p, f) {
        return p.then(function () {
          return maybeConvertToWebp(f, f.name).then(function (conv) {
            var expression = normalizeExpression(f.name.replace(/\.[^.]+$/, ""));
            if (!expression) throw new Error("파일명에서 키워드를 만들 수 없습니다: " + f.name);
            return uploadAsset(owner, expression, conv.dataUrl).then(function () { done++; });
          }).catch(function (e) { failed.push(f.name + " (" + e.message + ")"); });
        });
      }, Promise.resolve()).then(function () {
        if (failed.length > 0) toast("일부 업로드 실패:\n" + failed.slice(0, 5).join("\n"), "err");
        return done;
      });
    });
  }

  /* ═══════════════════ ZIP 읽기/쓰기 ═══════════════════ */
  function readZipEntries(buf) {
    var view = new DataView(buf);
    var u8 = new Uint8Array(buf);
    // EOCD 검색
    var eocd = -1;
    for (var i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 65536); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("ZIP 형식이 아닙니다.");
    var count = view.getUint16(eocd + 10, true);
    var cdOffset = view.getUint32(eocd + 16, true);
    var entries = [];
    var p = cdOffset;
    for (var e = 0; e < count; e++) {
      if (view.getUint32(p, true) !== 0x02014b50) break;
      var method = view.getUint16(p + 10, true);
      var compSize = view.getUint32(p + 20, true);
      var nameLen = view.getUint16(p + 28, true);
      var extraLen = view.getUint16(p + 30, true);
      var commentLen = view.getUint16(p + 32, true);
      var localOffset = view.getUint32(p + 42, true);
      var nameBytes = u8.subarray(p + 46, p + 46 + nameLen);
      var name = new TextDecoder("utf-8").decode(nameBytes);
      entries.push({ name: name, method: method, compSize: compSize, localOffset: localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries.filter(function (en) {
      if (en.name.slice(-1) === "/") return false;
      if (en.name.indexOf("__MACOSX") !== -1) return false;
      var base = en.name.split("/").pop();
      if (!base || base.charAt(0) === ".") return false;
      return ALLOWED_EXT.indexOf(extOf(base)) !== -1;
    }).map(function (en) {
      return {
        name: en.name.split("/").pop(),
        getBlob: function () {
          var lp = en.localOffset;
          if (view.getUint32(lp, true) !== 0x04034b50) return Promise.reject(new Error("ZIP 로컬 헤더 오류"));
          var lNameLen = view.getUint16(lp + 26, true);
          var lExtraLen = view.getUint16(lp + 28, true);
          var dataStart = lp + 30 + lNameLen + lExtraLen;
          var raw = u8.subarray(dataStart, dataStart + en.compSize);
          if (en.method === 0) return Promise.resolve(new Blob([raw]));
          if (en.method === 8) {
            if (typeof DecompressionStream === "undefined") {
              return Promise.reject(new Error("이 브라우저는 압축 해제를 지원하지 않습니다."));
            }
            var ds = new DecompressionStream("deflate-raw");
            var stream = new Blob([raw]).stream().pipeThrough(ds);
            return new Response(stream).blob();
          }
          return Promise.reject(new Error("지원하지 않는 압축 방식: " + en.method));
        },
      };
    });
  }

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    var c = 0xffffffff;
    for (var i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildZip(files) {
    // files: [{name, u8}] — 무압축(stored) ZIP 생성
    var enc = new TextEncoder();
    var localParts = [];
    var centralParts = [];
    var offset = 0;
    files.forEach(function (f) {
      var nameBytes = enc.encode(f.name);
      var crc = crc32(f.u8);
      var local = new Uint8Array(30 + nameBytes.length);
      var lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8 이름 플래그
      lv.setUint16(8, 0, true);      // stored
      lv.setUint32(14, crc, true);
      lv.setUint32(18, f.u8.length, true);
      lv.setUint32(22, f.u8.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      localParts.push(local, f.u8);

      var central = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, f.u8.length, true);
      cv.setUint32(24, f.u8.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length + f.u8.length;
    });
    var centralSize = centralParts.reduce(function (s, p) { return s + p.length; }, 0);
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    return new Blob(localParts.concat(centralParts, [eocd]), { type: "application/zip" });
  }

  function downloadBlob(blob, filename) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 800);
  }

  /* ═══════════════════ 패널 UI ═══════════════════ */
  var panelState = {
    tab: "assets",
    charId: null,
    search: "",
    selection: {},
  };

  function closePanel() {
    ["mca-overlay", "mca-panel"].forEach(function (id) {
      var n = document.getElementById(id);
      if (n) n.remove();
    });
  }

  function openPanel() {
    closePanel();
    var overlay = el("div");
    overlay.id = "mca-overlay";
    overlay.addEventListener("click", closePanel);
    uiRoot().appendChild(overlay);

    var panel = el("div");
    panel.id = "mca-panel";
    panel.addEventListener("click", function (e) { e.stopPropagation(); });
    uiRoot().appendChild(panel);

    fetchChatInfo(true).then(function (info) {
      if (info && info.characterIds.length > 0) {
        if (!panelState.charId || info.characterIds.indexOf(panelState.charId) === -1) {
          panelState.charId = info.characterIds[0];
        }
      }
      renderPanel(panel, info);
    });
  }

  function mkSwitch(checked, onChange) {
    var wrap = el("label", "mca-switch");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !!checked;
    if (onChange) input.addEventListener("change", function () { onChange(input.checked); });
    wrap.appendChild(input);
    wrap.appendChild(el("span", "mca-switch-track"));
    return wrap;
  }

  function settingRow(label, hint, control) {
    var row = el("div", "mca-setrow");
    var left = el("div", "mca-setrow-text");
    left.appendChild(el("div", "mca-setrow-label", label));
    if (hint) left.appendChild(el("div", "mca-setrow-hint", hint));
    row.appendChild(left);
    var right = el("div", "mca-setrow-ctl");
    right.appendChild(control);
    row.appendChild(right);
    return row;
  }

  var ICONS = {
    close: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    eye: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 2 20 20"/><path d="M6.7 6.7C4 8.5 2 12 2 12s3.5 7 10 7c1.9 0 3.5-.5 4.9-1.3M10.6 5.1c.5-.1.9-.1 1.4-.1 6.5 0 10 7 10 7s-.8 1.6-2.4 3.2"/></svg>',
    tag: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2H2v10l9.3 9.3a2 2 0 0 0 2.8 0l7.2-7.2a2 2 0 0 0 0-2.8Z"/><circle cx="7.5" cy="7.5" r=".5"/></svg>',
    pen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>',
  };

  function renderPanel(panel, chatInfo) {
    panel.innerHTML = "";

    /* 헤더 */
    var head = el("div", "mca-head");
    var title = el("div", "mca-title");
    title.appendChild(el("span", null, "캐릭터 에셋"));
    title.appendChild(el("span", "mca-ver", "v2.0 ST"));
    head.appendChild(title);

    var headBtns = el("div", "mca-head-btns");
    var masterWrap = el("div", "mca-master");
    masterWrap.appendChild(el("span", "mca-master-label", settings.enabled ? "켜짐" : "꺼짐"));
    masterWrap.appendChild(mkSwitch(settings.enabled, function (v) {
      settings.enabled = v;
      saveSettings();
      if (v) syncChatEntries().then(function () { toast("프롬프트 주입을 다시 활성화했습니다."); });
      else disableAllEntries();
      renderPanel(panel, chatInfo);
    }));
    headBtns.appendChild(masterWrap);
    var closeBtn = el("button", "mca-iconbtn mca-close");
    closeBtn.innerHTML = ICONS.close;
    closeBtn.setAttribute("aria-label", "닫기");
    closeBtn.addEventListener("click", closePanel);
    headBtns.appendChild(closeBtn);
    head.appendChild(headBtns);
    panel.appendChild(head);

    /* 상태바 */
    var status = el("div", "mca-statusbar");
    var statusText = el("span", "mca-status-text", "에셋 현황 불러오는 중…");
    status.appendChild(statusText);
    var refreshBtn = el("button", "mca-btn mca-btn-sm mca-btn-ghost");
    refreshBtn.innerHTML = ICONS.refresh + "<span>주입 갱신</span>";
    refreshBtn.addEventListener("click", function () {
      refreshBtn.disabled = true;
      syncChatEntries().then(function () {
        markRenderDirty();
        scheduleRender();
        refreshBtn.disabled = false;
        toast("키워드·프롬프트 주입을 갱신했습니다.");
        updateStatusbar(statusText);
      }).catch(function (e) {
        refreshBtn.disabled = false;
        toast("갱신 실패: " + e.message, "err");
      });
    });
    status.appendChild(refreshBtn);
    panel.appendChild(status);
    updateStatusbar(statusText);

    /* 탭 */
    var tabs = el("div", "mca-tabs");
    [["prompt", "프롬프트"], ["assets", "에셋"], ["render", "표시"], ["tools", "도구"]].forEach(function (t) {
      var b = el("button", "mca-tab" + (panelState.tab === t[0] ? " mca-tab-on" : ""), t[1]);
      b.addEventListener("click", function () {
        panelState.tab = t[0];
        renderPanel(panel, chatInfo);
      });
      tabs.appendChild(b);
    });
    panel.appendChild(tabs);

    var body = el("div", "mca-body");
    panel.appendChild(body);

    if (panelState.tab === "prompt") renderPromptTab(body);
    else if (panelState.tab === "assets") renderAssetsTab(body, chatInfo, panel);
    else if (panelState.tab === "render") renderRenderTab(body);
    else renderToolsTab(body, chatInfo);
  }

  function updateStatusbar(node) {
    var charId = panelState.charId;
    if (!charId) { node.textContent = "채팅에 캐릭터가 없습니다. 채팅을 연 상태에서 사용하세요."; return; }
    activeAssetsOf(charId).then(function (assets) {
      var kw = buildKeywordStrings(assets);
      var name = (chatInfoCache.names && chatInfoCache.names[charId]) || charId;
      node.textContent = name + " — 에셋 " + kw.count + "개 · 키워드 " +
        (settings.renderer.randomAsset ? kw.autogen.split(", ").filter(Boolean).length : kw.count) + "개";
    });
  }

  function disableAllEntries() {
    clearInjection();
    toast("에셋 프롬프트 주입을 껐습니다.");
  }

  /* ── 프롬프트 탭 ── */
  var promptTabState = { mode: "rp" };

  function renderPromptTab(body) {
    /* 모드별 사용 여부 */
    var modeSec = el("div", "mca-section");
    modeSec.appendChild(el("div", "mca-section-title", "모드별 사용"));
    /* ST판: 채팅별 모드 선택 */
    var cmSeg = el("div", "mca-seg");
    [["", "기본값 (" + (settings.defaultMode === "convo" ? "Convo" : "RP") + ")"], ["rp", "RP"], ["convo", "Convo"]].forEach(function (mo) {
      var b = el("button", "mca-seg-btn" + (chatModeRaw() === mo[0] ? " mca-seg-on" : ""), mo[1]);
      b.addEventListener("click", function () {
        if (!activeChatId()) { toast("채팅을 연 상태에서 고를 수 있습니다.", "err"); return; }
        setChatMode(mo[0]);
        renderPromptTab(clearBody(body));
      });
      cmSeg.appendChild(b);
    });
    modeSec.appendChild(settingRow("이 채팅의 모드", "실리태번엔 RP/대화 모드 구분이 없어서 채팅마다 고릅니다", cmSeg));
    var dmSel = el("select", "mca-select");
    [["rp", "RP"], ["convo", "Convo"]].forEach(function (mo) {
      var o = el("option", null, mo[1]);
      o.value = mo[0];
      if (settings.defaultMode === mo[0]) o.selected = true;
      dmSel.appendChild(o);
    });
    dmSel.addEventListener("change", function () {
      settings.defaultMode = dmSel.value === "convo" ? "convo" : "rp";
      saveSettings();
      applyInjection();
      renderPromptTab(clearBody(body));
    });
    modeSec.appendChild(settingRow("새 채팅 기본 모드", "채팅별로 안 골랐을 때 쓰는 모드", dmSel));
    /* 주입 위치 */
    var posSel = el("select", "mca-select");
    [["in_chat", "채팅 안 (깊이)"], ["in_prompt", "캐릭터 설명 뒤"]].forEach(function (mo) {
      var o = el("option", null, mo[1]);
      o.value = mo[0];
      if (settings.injectPosition === mo[0]) o.selected = true;
      posSel.appendChild(o);
    });
    posSel.addEventListener("change", function () {
      settings.injectPosition = posSel.value === "in_prompt" ? "in_prompt" : "in_chat";
      saveSettings();
      applyInjection();
      renderPromptTab(clearBody(body));
    });
    modeSec.appendChild(settingRow("주입 위치", null, posSel));
    if (settings.injectPosition === "in_chat") {
      var depthIn = document.createElement("input");
      depthIn.type = "number";
      depthIn.min = "0";
      depthIn.max = "100";
      depthIn.className = "mca-input mca-input-num";
      depthIn.value = String(settings.injectDepth);
      depthIn.addEventListener("change", function () {
        var d = parseInt(depthIn.value, 10);
        settings.injectDepth = isNaN(d) || d < 0 ? 0 : Math.min(d, 100);
        depthIn.value = String(settings.injectDepth);
        saveSettings();
        applyInjection();
      });
      modeSec.appendChild(settingRow("주입 깊이", "0 = 마지막 메시지 뒤, 1 = 마지막 메시지 앞", depthIn));
    }
    var roleSel = el("select", "mca-select");
    [[0, "시스템"], [1, "사용자"], [2, "AI"]].forEach(function (mo) {
      var o = el("option", null, mo[1]);
      o.value = String(mo[0]);
      if (settings.injectRole === mo[0]) o.selected = true;
      roleSel.appendChild(o);
    });
    roleSel.addEventListener("change", function () {
      settings.injectRole = parseInt(roleSel.value, 10) || 0;
      saveSettings();
      applyInjection();
    });
    modeSec.appendChild(settingRow("주입 역할", null, roleSel));
    modeSec.appendChild(settingRow("RP 프롬프트 사용", "장면 감정마다 자유롭게 삽입", mkSwitch(settings.enabledRoleplay !== false, function (v) {
      settings.enabledRoleplay = v;
      saveSettings();
      syncChatEntries();
    })));
    modeSec.appendChild(settingRow("Convo 프롬프트 사용", "일상 대화에선 가끔만 (별도 프롬프트)", mkSwitch(settings.enabledConversation !== false, function (v) {
      settings.enabledConversation = v;
      saveSettings();
      syncChatEntries();
    })));
    body.appendChild(modeSec);

    /* 프롬프트 편집 */
    var section = el("div", "mca-section");
    var headRow = el("div", "mca-row mca-between");
    headRow.appendChild(el("div", "mca-section-title", "프롬프트 편집"));
    var seg = el("div", "mca-seg");
    [["rp", "RP"], ["convo", "Convo"]].forEach(function (mo) {
      var b = el("button", "mca-seg-btn" + (promptTabState.mode === mo[0] ? " mca-seg-on" : ""), mo[1]);
      b.addEventListener("click", function () {
        promptTabState.mode = mo[0];
        renderPromptTab(clearBody(body));
      });
      seg.appendChild(b);
    });
    headRow.appendChild(seg);
    section.appendChild(headRow);

    var isConvo = promptTabState.mode === "convo";

    var ta = document.createElement("textarea");
    ta.className = "mca-textarea";
    ta.rows = 13;
    ta.value = isConvo ? (settings.convoPrompt || "") : (settings.imagePrompt || "");
    ta.addEventListener("input", function () {
      if (isConvo) settings.convoPrompt = ta.value;
      else settings.imagePrompt = ta.value;
      saveSettings();
    });

    if (!isConvo) {
      var presetRow = el("div", "mca-row mca-wrap");
      var sel = el("select", "mca-select");
      settings.presets.forEach(function (p) {
        var o = el("option", null, p.name);
        o.value = p.id;
        if (p.id === settings.currentPresetId) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener("change", function () {
        var p = settings.presets.find(function (x) { return x.id === sel.value; });
        if (!p) return;
        settings.currentPresetId = p.id;
        settings.imagePrompt = p.prompt;
        ta.value = p.prompt;
        saveSettings();
      });
      presetRow.appendChild(sel);

      function mkBtn(label, fn, cls) {
        var b = el("button", "mca-btn mca-btn-sm" + (cls ? " " + cls : ""), label);
        b.addEventListener("click", fn);
        presetRow.appendChild(b);
        return b;
      }
      mkBtn("새 프리셋", function () {
        var name = window.prompt("새 프리셋 이름:");
        if (!name) return;
        var p = { id: uid(), name: name.trim(), prompt: ta.value };
        settings.presets.push(p);
        settings.currentPresetId = p.id;
        settings.imagePrompt = p.prompt;
        saveSettings();
        renderPromptTab(clearBody(body));
      });
      mkBtn("이름 변경", function () {
        var p = settings.presets.find(function (x) { return x.id === settings.currentPresetId; });
        if (!p) return;
        var name = window.prompt("프리셋 이름:", p.name);
        if (!name) return;
        p.name = name.trim();
        saveSettings();
        renderPromptTab(clearBody(body));
      });
      mkBtn("삭제", function () {
        if (settings.presets.length <= 1) { toast("마지막 프리셋은 삭제할 수 없습니다.", "err"); return; }
        if (!window.confirm("현재 프리셋을 삭제할까요?")) return;
        settings.presets = settings.presets.filter(function (x) { return x.id !== settings.currentPresetId; });
        settings.currentPresetId = settings.presets[0].id;
        settings.imagePrompt = settings.presets[0].prompt;
        saveSettings();
        renderPromptTab(clearBody(body));
      }, "mca-btn-danger");
      mkBtn("내보내기", function () {
        var blob = new Blob([JSON.stringify({ presets: settings.presets }, null, 2)], { type: "application/json" });
        downloadBlob(blob, "character-assets-presets.json");
      });
      mkBtn("불러오기", function () {
        pickFile(".json", false, function (files) {
          files[0].text().then(function (txt) {
            var data = JSON.parse(txt);
            var list = Array.isArray(data) ? data : data.presets;
            if (!Array.isArray(list)) throw new Error("presets 배열이 없습니다.");
            var added = 0;
            list.forEach(function (p) {
              if (!p || !p.name || !p.prompt) return;
              var existing = settings.presets.find(function (x) { return x.name === p.name; });
              if (existing) existing.prompt = p.prompt;
              else settings.presets.push({ id: uid(), name: p.name, prompt: p.prompt });
              added++;
            });
            saveSettings();
            toast(added + "개 프리셋을 불러왔습니다.");
            renderPromptTab(clearBody(body));
          }).catch(function (e) { toast("불러오기 실패: " + e.message, "err"); });
        });
      });
      section.appendChild(presetRow);
    } else {
      section.appendChild(el("div", "mca-hint",
        "Convo(대화) 모드 전용 프롬프트입니다. 단톡 흐름을 해치지 않도록 낮은 빈도를 권장합니다."));
      var resetRow = el("div", "mca-row");
      var resetBtn = el("button", "mca-btn mca-btn-sm", "기본값으로 되돌리기");
      resetBtn.addEventListener("click", function () {
        settings.convoPrompt = DEFAULT_CONVO_PROMPT;
        ta.value = DEFAULT_CONVO_PROMPT;
        saveSettings();
      });
      resetRow.appendChild(resetBtn);
      section.appendChild(resetRow);
    }

    section.appendChild(ta);

    var saveRow = el("div", "mca-row");
    var saveBtn = el("button", "mca-btn mca-btn-primary", "저장 & 주입 갱신");
    saveBtn.addEventListener("click", function () {
      if (isConvo) {
        settings.convoPrompt = ta.value;
      } else {
        var p = settings.presets.find(function (x) { return x.id === settings.currentPresetId; });
        if (p) p.prompt = ta.value;
        settings.imagePrompt = ta.value;
      }
      saveSettings();
      syncChatEntries();
      toast("저장하고 주입을 갱신했습니다.");
    });
    saveRow.appendChild(saveBtn);
    section.appendChild(saveRow);
    body.appendChild(section);

    /* 매크로 안내 */
    var macroSec = el("div", "mca-section");
    macroSec.appendChild(el("div", "mca-section-title", "지원 매크로 (주입 시 자동 치환)"));
    var macros = [
      ["{{img_keywords_autogen}}", "자동 감지된 에셋 파일명 목록 (확장자 포함)"],
      ["{{img_keywords_grouped}}", "그룹핑된 키워드 목록 — 예: angry_[1, 2, 3], happy"],
      ["{{img_keywords}}", "수동 키워드 목록 (에셋 탭에서 설정, 없으면 자동 목록)"],
      ["{{charkey}}", "에셋 폴더 키 (링크·버전 반영)"],
      ["{{img_count}}", "활성 에셋 총 개수"],
      ["{{img_rand::PREFIX}}", "(메시지 출력용) 프리픽스 그룹에서 랜덤 이미지"],
      ["{{img_resolve::NAME}}", "(메시지 출력용) 에셋 이름 → URL 치환"],
    ];
    var dl = el("div", "mca-macro-list");
    macros.forEach(function (mrow) {
      var r = el("div", "mca-macro-row");
      r.appendChild(el("code", "mca-macro-code", mrow[0]));
      r.appendChild(el("span", "mca-macro-desc", mrow[1]));
      dl.appendChild(r);
    });
    macroSec.appendChild(dl);
    macroSec.appendChild(el("div", "mca-hint",
      "프롬프트는 확장 주입(setExtensionPrompt)으로 들어가며, 채팅 모드에 맞는 RP/Convo 프롬프트 하나만 쓰입니다. 에셋 변경·생성 직전에 자동 갱신됩니다. " +
      "그룹챗에서 특정 인물을 지정하려면 {{img::캐릭터명::키워드.ext}} 형식을 사용합니다."));
    body.appendChild(macroSec);
  }

  function clearBody(body) {
    body.innerHTML = "";
    return body;
  }

  function pickFile(accept, multiple, cb) {
    var input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = !!multiple;
    input.addEventListener("change", function () {
      if (input.files && input.files.length > 0) cb(input.files);
    });
    input.click();
  }

  /* ── 에셋 탭 ── */
  function renderAssetsTab(body, chatInfo, panel) {
    var charSec = el("div", "mca-section");
    var charRow = el("div", "mca-row");
    charRow.appendChild(el("span", "mca-label", "캐릭터"));
    var charSel = el("select", "mca-select");
    var ids = chatInfo ? chatInfo.characterIds : [];
    ids.forEach(function (id) {
      var o = el("option", null, (chatInfo.names[id] || id));
      o.value = id;
      if (id === panelState.charId) o.selected = true;
      charSel.appendChild(o);
    });
    if (ids.length === 0) {
      var o0 = el("option", null, "(채팅 캐릭터 없음)");
      o0.value = "";
      charSel.appendChild(o0);
    }
    charSel.addEventListener("change", function () {
      panelState.charId = charSel.value || null;
      panelState.selection = {};
      renderPanel(panel, chatInfo);
    });
    charRow.appendChild(charSel);

    var searchAllBtn = el("button", "mca-btn mca-btn-sm", "다른 캐릭터 검색");
    searchAllBtn.addEventListener("click", function () {
      var q = window.prompt("캐릭터 이름 검색:");
      if (q == null) return;
      Promise.resolve().then(function () {
        var needle = q.trim().toLowerCase();
        var rows = stChars().filter(function (ch) {
          return ch && ch.avatar && String(ch.name || "").toLowerCase().indexOf(needle) !== -1;
        }).map(function (ch) { return { id: ch.avatar, name: ch.name }; });
        if (rows.length === 0) { toast("검색 결과가 없습니다.", "err"); return; }
        var lines = rows.slice(0, 15).map(function (r, i) { return (i + 1) + ". " + charNameOf(r); });
        var pick = window.prompt("번호를 입력하세요:\n" + lines.join("\n"));
        var idx = parseInt(pick, 10) - 1;
        if (isNaN(idx) || idx < 0 || idx >= rows.length) return;
        panelState.charId = rows[idx].id;
        chatInfoCache.names[rows[idx].id] = charNameOf(rows[idx]);
        if (chatInfo && chatInfo.characterIds.indexOf(rows[idx].id) === -1) {
          chatInfo.characterIds.push(rows[idx].id);
        }
        renderPanel(panel, chatInfo);
      }).catch(function (e) { toast("검색 실패: " + e.message, "err"); });
    });
    charRow.appendChild(searchAllBtn);
    charSec.appendChild(charRow);
    body.appendChild(charSec);

    var charId = panelState.charId;
    if (!charId) {
      body.appendChild(el("div", "mca-hint", "채팅을 연 상태에서 사용하거나, 위에서 캐릭터를 검색해 선택하세요."));
      return;
    }
    var cfg = charCfg(charId);

    /* 캐릭터별 설정: 주입 on/off · 링크 · 버전 */
    var optSec = el("div", "mca-section");
    var enRow = el("div", "mca-row");
    var enChk = mkCheckbox(cfg.enabled, function (v) {
      cfg.enabled = v;
      saveSettings();
      syncCharEntry(charId, chatInfoCache.names[charId]);
    });
    enRow.appendChild(enChk);
    enRow.appendChild(el("span", "mca-label", "이 캐릭터에 이미지 프롬프트 주입"));
    optSec.appendChild(enRow);

    // 에셋 링크
    var linkRow = el("div", "mca-row");
    linkRow.appendChild(el("span", "mca-label", "에셋 링크"));
    var linkSel = el("select", "mca-select");
    var noneOpt = el("option", null, "(사용 안 함 — 자기 폴더)");
    noneOpt.value = "";
    linkSel.appendChild(noneOpt);
    ids.filter(function (id) { return id !== charId; }).forEach(function (id) {
      var o = el("option", null, chatInfo.names[id] || id);
      o.value = id;
      if (cfg.linkedCharacter === id) o.selected = true;
      linkSel.appendChild(o);
    });
    if (cfg.linkedCharacter && ids.indexOf(cfg.linkedCharacter) === -1) {
      var oCur = el("option", null, cfg.linkedCharacter + " (현재 링크)");
      oCur.value = cfg.linkedCharacter;
      oCur.selected = true;
      linkSel.appendChild(oCur);
    }
    linkSel.addEventListener("change", function () {
      cfg.linkedCharacter = linkSel.value;
      saveSettings();
      markRenderDirty();
      syncCharEntry(charId, chatInfoCache.names[charId]);
      renderPanel(panel, chatInfo);
    });
    linkRow.appendChild(linkSel);
    linkRow.appendChild(el("span", "mca-hint-inline", "다른 캐릭터의 에셋 폴더를 공유 (링크 중엔 업로드/삭제 잠금)"));
    optSec.appendChild(linkRow);

    // 에셋 버전
    var verRow = el("div", "mca-row mca-wrap");
    verRow.appendChild(el("span", "mca-label", "에셋 버전"));
    var verSel = el("select", "mca-select");
    var defOpt = el("option", null, "(기본)");
    defOpt.value = "";
    verSel.appendChild(defOpt);
    cfg.assetPresets.forEach(function (nm) {
      var o = el("option", null, nm);
      o.value = nm;
      if (cfg.activeAssetPreset === nm) o.selected = true;
      verSel.appendChild(o);
    });
    verSel.addEventListener("change", function () {
      cfg.activeAssetPreset = verSel.value;
      saveSettings();
      markRenderDirty();
      syncCharEntry(charId, chatInfoCache.names[charId]);
      renderPanel(panel, chatInfo);
    });
    verRow.appendChild(verSel);
    var verAdd = el("button", "mca-btn mca-btn-sm", "추가");
    verAdd.addEventListener("click", function () {
      var nm = window.prompt("새 에셋 버전 이름 (예: 공통, BL, 겨울옷):");
      if (!nm) return;
      nm = nm.trim();
      if (cfg.assetPresets.indexOf(nm) !== -1) { toast("이미 있는 버전입니다.", "err"); return; }
      cfg.assetPresets.push(nm);
      cfg.activeAssetPreset = nm;
      saveSettings();
      renderPanel(panel, chatInfo);
    });
    verRow.appendChild(verAdd);
    var verDel = el("button", "mca-btn mca-btn-sm mca-btn-danger", "버전 삭제");
    verDel.addEventListener("click", function () {
      if (!cfg.activeAssetPreset) { toast("기본 버전은 삭제할 수 없습니다.", "err"); return; }
      if (!window.confirm("버전 '" + cfg.activeAssetPreset + "'을 목록에서 삭제할까요?\n(업로드된 파일은 서버에 남습니다. 파일까지 지우려면 먼저 에셋을 모두 삭제하세요.)")) return;
      cfg.assetPresets = cfg.assetPresets.filter(function (x) { return x !== cfg.activeAssetPreset; });
      cfg.activeAssetPreset = "";
      saveSettings();
      renderPanel(panel, chatInfo);
    });
    verRow.appendChild(verDel);
    optSec.appendChild(verRow);

    // 수동 키워드
    var kwRow = el("div", "mca-row");
    kwRow.appendChild(el("span", "mca-label", "{{img_keywords}}"));
    var kwInput = el("input", "mca-input");
    kwInput.type = "text";
    kwInput.placeholder = "수동 키워드 (쉼표 구분, 비우면 자동 목록 사용)";
    kwInput.value = cfg.manualKeywords || "";
    kwInput.addEventListener("change", function () {
      cfg.manualKeywords = kwInput.value.trim();
      saveSettings();
      syncCharEntry(charId, chatInfoCache.names[charId]);
    });
    kwRow.appendChild(kwInput);
    optSec.appendChild(kwRow);
    body.appendChild(optSec);

    var linked = !!cfg.linkedCharacter;
    var owner = ownerFolderFor(charId);

    /* 업로드 */
    var upSec = el("div", "mca-section");
    upSec.appendChild(el("div", "mca-section-title", "업로드" + (linked ? " (링크 중 — 잠김)" : "")));
    var upRow = el("div", "mca-row mca-wrap");

    function afterUpload(count) {
      if (count > 0) {
        toast(count + "개 에셋을 업로드했습니다.");
        markRenderDirty();
        syncCharEntry(charId, chatInfoCache.names[charId]);
        renderPanel(panel, chatInfo);
      }
    }

    var upBtn = el("button", "mca-btn", "이미지 업로드");
    upBtn.disabled = linked;
    upBtn.addEventListener("click", function () {
      pickFile("image/*", true, function (files) {
        uploadFiles(owner, files).then(afterUpload);
      });
    });
    upRow.appendChild(upBtn);

    var zipBtn = el("button", "mca-btn", "ZIP 업로드");
    zipBtn.disabled = linked;
    zipBtn.addEventListener("click", function () {
      pickFile(".zip", false, function (files) {
        files[0].arrayBuffer().then(function (buf) {
          var entries = readZipEntries(buf);
          if (entries.length === 0) { toast("ZIP 안에 이미지가 없습니다.", "err"); return; }
          toast("ZIP에서 " + entries.length + "개 이미지 추출 중…");
          Promise.all(entries.map(function (en) {
            return en.getBlob().then(function (blob) {
              return new File([blob], en.name, { type: "image/" + extOf(en.name) });
            });
          })).then(function (fileList) {
            uploadFiles(owner, fileList).then(afterUpload);
          });
        }).catch(function (e) { toast("ZIP 처리 실패: " + e.message, "err"); });
      });
    });
    upRow.appendChild(zipBtn);

    var urlBtn = el("button", "mca-btn", "URL로 추가");
    urlBtn.disabled = linked;
    urlBtn.addEventListener("click", function () {
      var url = window.prompt("이미지 URL:");
      if (!url) return;
      var label = window.prompt("키워드(파일명, 확장자 제외):", (url.split("/").pop() || "").replace(/\.[^.]+$/, "").split("?")[0]);
      if (!label) return;
      fetch(url).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.blob();
      }).then(function (blob) {
        var ext = (blob.type.split("/")[1] || extOf(url) || "png").replace("jpeg", "jpg");
        if (ALLOWED_EXT.indexOf(ext) === -1) ext = "png";
        var f = new File([blob], label + "." + ext, { type: blob.type || "image/png" });
        uploadFiles(owner, [f]).then(afterUpload);
      }).catch(function (e) {
        toast("URL 다운로드 실패 (CORS 제한일 수 있음): " + e.message + "\n이미지를 저장한 뒤 파일 업로드를 이용하세요.", "err");
      });
    });
    upRow.appendChild(urlBtn);
    upSec.appendChild(upRow);

    var optRow = el("div", "mca-row mca-wrap");
    var webpChk = mkCheckbox(settings.convertToWebp, function (v) { settings.convertToWebp = v; saveSettings(); });
    optRow.appendChild(webpChk);
    optRow.appendChild(el("span", "mca-label-sm", "WebP 자동 변환 (PNG/JPEG, GIF 제외)"));
    var owChk = mkCheckbox(settings.confirmOverwrite, function (v) { settings.confirmOverwrite = v; saveSettings(); });
    optRow.appendChild(owChk);
    optRow.appendChild(el("span", "mca-label-sm", "덮어쓰기 확인"));
    upSec.appendChild(optRow);

    var dropZone = el("div", "mca-dropzone", linked ? "링크 사용 중 — 원본 캐릭터에서 관리하세요" : "여기로 이미지/ZIP을 끌어다 놓아도 업로드됩니다");
    if (!linked) {
      dropZone.addEventListener("dragover", function (e) { e.preventDefault(); dropZone.classList.add("mca-drag"); });
      dropZone.addEventListener("dragleave", function () { dropZone.classList.remove("mca-drag"); });
      dropZone.addEventListener("drop", function (e) {
        e.preventDefault();
        dropZone.classList.remove("mca-drag");
        var files = Array.prototype.slice.call(e.dataTransfer.files || []);
        var zips = files.filter(function (f) { return extOf(f.name) === "zip"; });
        var imgs = files.filter(function (f) { return ALLOWED_EXT.indexOf(extOf(f.name)) !== -1; });
        var work = Promise.resolve(0);
        if (imgs.length > 0) work = uploadFiles(owner, imgs);
        zips.forEach(function (z) {
          work = work.then(function (c) {
            return z.arrayBuffer().then(function (buf) {
              var entries = readZipEntries(buf);
              return Promise.all(entries.map(function (en) {
                return en.getBlob().then(function (blob) { return new File([blob], en.name); });
              })).then(function (fl) {
                return uploadFiles(owner, fl).then(function (c2) { return c + c2; });
              });
            });
          });
        });
        work.then(afterUpload).catch(function (er) { toast("업로드 실패: " + er.message, "err"); });
      });
    }
    upSec.appendChild(dropZone);
    body.appendChild(upSec);

    /* 에셋 목록 */
    var listSec = el("div", "mca-section");
    var listHead = el("div", "mca-row mca-wrap");
    listHead.appendChild(el("div", "mca-section-title", "에셋 목록"));
    var searchInput = el("input", "mca-input mca-input-search");
    searchInput.type = "search";
    searchInput.placeholder = "키워드 검색…";
    searchInput.value = panelState.search;
    listHead.appendChild(searchInput);
    var galleryBtn = el("button", "mca-btn mca-btn-sm", "갤러리");
    galleryBtn.addEventListener("click", function () { openGallery(charId); });
    listHead.appendChild(galleryBtn);
    var renameBtn = el("button", "mca-btn mca-btn-sm", "이름 정돈");
    renameBtn.disabled = linked;
    renameBtn.addEventListener("click", function () { openSmartRename(charId, panel, chatInfo); });
    listHead.appendChild(renameBtn);
    listSec.appendChild(listHead);

    var bulkRow = el("div", "mca-row mca-wrap");
    var selAllChk = mkCheckbox(false, null);
    bulkRow.appendChild(selAllChk);
    bulkRow.appendChild(el("span", "mca-label-sm", "전체 선택"));
    var bulkDelBtn = el("button", "mca-btn mca-btn-sm mca-btn-danger", "선택 삭제");
    bulkDelBtn.disabled = true;
    bulkRow.appendChild(bulkDelBtn);
    listSec.appendChild(bulkRow);

    var grid = el("div", "mca-grid");
    listSec.appendChild(grid);
    body.appendChild(listSec);

    var allAssets = [];

    function refreshBulkBtn() {
      var count = Object.keys(panelState.selection).filter(function (k) { return panelState.selection[k]; }).length;
      bulkDelBtn.disabled = count === 0 || linked;
      bulkDelBtn.textContent = count > 0 ? "선택 삭제 (" + count + ")" : "선택 삭제";
    }

    function drawGrid() {
      grid.innerHTML = "";
      var q = normKey(panelState.search);
      var shown = allAssets.filter(function (a) { return !q || normKey(a.filename).indexOf(q) !== -1; });
      if (shown.length === 0) {
        grid.appendChild(el("div", "mca-hint", allAssets.length === 0 ? "아직 에셋이 없습니다. 위에서 업로드하세요." : "검색 결과가 없습니다."));
        return;
      }
      shown.forEach(function (a) {
        var disabled = cfg.disabledAssets.some(function (f) { return normKey(f) === normKey(a.filename); });
        var card = el("div", "mca-card" + (disabled ? " mca-card-off" : ""));

        var chk = mkCheckbox(!!panelState.selection[a.filename], function (v) {
          panelState.selection[a.filename] = v;
          refreshBulkBtn();
        });
        chk.classList.add("mca-card-chk");
        card.appendChild(chk);

        if (a.native) card.appendChild(el("span", "mca-card-badge", "스프라이트"));

        var thumb = document.createElement("img");
        thumb.className = "mca-thumb";
        thumb.loading = "lazy";
        thumb.src = a.url;
        thumb.alt = a.filename;
        thumb.addEventListener("click", function () { openLightbox(allAssets, allAssets.indexOf(a)); });
        card.appendChild(thumb);

        card.appendChild(el("div", "mca-card-name", a.filename));

        var acts = el("div", "mca-card-acts");
        function act(iconSvg, titleText, fn, disabledAct) {
          var b = el("button", "mca-icon-btn");
          b.innerHTML = iconSvg;
          b.title = titleText;
          if (disabledAct) b.disabled = true;
          b.addEventListener("click", fn);
          acts.appendChild(b);
        }
        act(disabled ? ICONS.eyeOff : ICONS.eye, disabled ? "다시 활성화" : "비활성화 (프롬프트·렌더 제외)", function () {
          if (disabled) {
            cfg.disabledAssets = cfg.disabledAssets.filter(function (f) { return normKey(f) !== normKey(a.filename); });
          } else {
            cfg.disabledAssets.push(a.filename);
          }
          saveSettings();
          markRenderDirty();
          syncCharEntry(charId, chatInfoCache.names[charId]);
          renderPanel(panel, chatInfo);
        });
        act(ICONS.tag, "{{img::" + a.filename + "}} 태그 복사", function () {
          var tag = "{{img::" + a.filename + "}}";
          (navigator.clipboard ? navigator.clipboard.writeText(tag) : Promise.reject()).then(function () {
            toast("복사됨: " + tag);
          }).catch(function () { window.prompt("복사하세요:", tag); });
        });
        act(ICONS.pen, a.native ? "Character Expressions(표정) 설정에서 관리하세요" : "이름 변경", function () {
          var newName = window.prompt("새 이름 (확장자 제외):", a.expression);
          if (!newName || newName === a.expression) return;
          fetch(a.url).then(function (r) { return r.blob(); }).then(function (blob) {
            return fileToDataUrl(blob).then(function (dataUrl) {
              return uploadAsset(owner, normalizeExpression(newName), dataUrl);
            });
          }).then(function () {
            return deleteAsset(owner, a.expression);
          }).then(function () {
            toast("이름을 변경했습니다.");
            markRenderDirty();
            syncCharEntry(charId, chatInfoCache.names[charId]);
            renderPanel(panel, chatInfo);
          }).catch(function (e) { toast("이름 변경 실패: " + e.message, "err"); });
        }, linked || a.native);
        act(ICONS.trash, a.native ? "Character Expressions(표정) 설정에서 관리하세요" : "삭제", function () {
          if (!window.confirm("'" + a.filename + "'을 삭제할까요?")) return;
          deleteAsset(owner, a.expression).then(function () {
            toast("삭제했습니다.");
            markRenderDirty();
            syncCharEntry(charId, chatInfoCache.names[charId]);
            renderPanel(panel, chatInfo);
          }).catch(function (e) { toast("삭제 실패: " + e.message, "err"); });
        }, linked || a.native);
        card.appendChild(acts);
        grid.appendChild(card);
      });
    }

    searchInput.addEventListener("input", function () {
      panelState.search = searchInput.value;
      drawGrid();
    });

    selAllChk.querySelector("input").addEventListener("change", function (e) {
      var v = e.target.checked;
      allAssets.forEach(function (a) { panelState.selection[a.filename] = v; });
      refreshBulkBtn();
      drawGrid();
    });

    bulkDelBtn.addEventListener("click", function () {
      var names = Object.keys(panelState.selection).filter(function (k) { return panelState.selection[k]; });
      if (names.length === 0) return;
      var byName = {};
      allAssets.forEach(function (a) { byName[a.filename] = a; });
      var deletable = names.filter(function (nm) { return byName[nm] && !byName[nm].native; });
      var skipped = names.length - deletable.length;
      if (deletable.length === 0) { toast("네이티브 스프라이트는 여기서 삭제할 수 없습니다.", "err"); return; }
      if (!window.confirm(deletable.length + "개 에셋을 삭제할까요?" +
        (skipped > 0 ? "\n(네이티브 스프라이트 " + skipped + "개는 제외됩니다)" : ""))) return;
      deletable.reduce(function (p, nm) {
        return p.then(function () {
          return deleteAsset(owner, byName[nm].expression).catch(function () {});
        });
      }, Promise.resolve()).then(function () {
        panelState.selection = {};
        toast(deletable.length + "개를 삭제했습니다.");
        markRenderDirty();
        syncCharEntry(charId, chatInfoCache.names[charId]);
        renderPanel(panel, chatInfo);
      });
    });

    combinedAssetsOf(charId).then(function (assets) {
      allAssets = assets;
      drawGrid();
      refreshBulkBtn();
    });
  }

  function mkCheckbox(checked, onChange) {
    var wrap = el("label", "mca-chk");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !!checked;
    if (onChange) input.addEventListener("change", function () { onChange(input.checked); });
    wrap.appendChild(input);
    wrap.appendChild(el("span", "mca-chk-box"));
    return wrap;
  }

  /* ── 표시 탭 ── */
  function renderRenderTab(body) {
    var sec = el("div", "mca-section");
    sec.appendChild(el("div", "mca-section-title", "내장 렌더러"));

    sec.appendChild(settingRow("렌더러 사용", "메시지의 {{img::…}} 태그를 이미지로 표시", mkSwitch(settings.renderer.enabled, function (v) {
      settings.renderer.enabled = v;
      saveSettings();
      scheduleRender();
    })));
    sec.appendChild(settingRow("클릭 확대", "인라인 이미지를 누르면 크게 보기", mkSwitch(settings.renderer.lightbox, function (v) {
      settings.renderer.lightbox = v;
      saveSettings();
    })));
    sec.appendChild(settingRow("지연 로딩", "화면에 보일 때만 이미지 로드 (긴 채팅 성능 개선)", mkSwitch(settings.renderer.lazy, function (v) {
      settings.renderer.lazy = v;
      saveSettings();
    })));
    sec.appendChild(settingRow("랜덤 에셋", "angry_1·angry_2가 있으면 AI에겐 angry만 알려주고 렌더 시 랜덤 선택", mkSwitch(settings.renderer.randomAsset, function (v) {
      settings.renderer.randomAsset = v;
      saveSettings();
      markRenderDirty();
      syncChatEntries();
    })));
    sec.appendChild(settingRow("표정 스프라이트 포함", "Character Expressions(표정) 스프라이트도 에셋으로 사용 (얼굴 표정 우선)", mkSwitch(settings.useNativeSprites, function (v) {
      settings.useNativeSprites = v;
      saveSettings();
      markRenderDirty();
      syncChatEntries();
    })));

    /* 최대 너비 */
    var widthCtl = el("div", "mca-rangewrap");
    var range = document.createElement("input");
    range.type = "range";
    range.className = "mca-range";
    range.min = "160";
    range.max = "640";
    range.step = "10";
    range.value = String(settings.renderer.maxWidth || 340);
    var rangeVal = el("span", "mca-range-val", (settings.renderer.maxWidth || 340) + "px");
    range.addEventListener("input", function () {
      settings.renderer.maxWidth = parseInt(range.value, 10);
      rangeVal.textContent = range.value + "px";
      applyStyleVars();
    });
    range.addEventListener("change", function () { saveSettings(); });
    widthCtl.appendChild(range);
    widthCtl.appendChild(rangeVal);
    sec.appendChild(settingRow("최대 너비", "인라인 이미지의 가로 폭 상한 (즉시 반영)", widthCtl));
    body.appendChild(sec);

    /* 표시 스타일 */
    var styleSec = el("div", "mca-section");
    styleSec.appendChild(el("div", "mca-section-title", "표시 스타일"));
    var sgrid = el("div", "mca-style-grid");
    RENDER_STYLES.forEach(function (s) {
      var card = el("button", "mca-style-pick" + (settings.renderer.styleId === s.id ? " mca-picked" : ""));
      var preview = el("span", "mca-style-preview mca-style-prev-" + s.id);
      preview.appendChild(el("span", "mca-style-prev-img"));
      card.appendChild(preview);
      card.appendChild(el("span", "mca-style-name", s.name));
      card.addEventListener("click", function () {
        settings.renderer.styleId = s.id;
        saveSettings();
        applyStyleVars();
        sgrid.querySelectorAll(".mca-style-pick").forEach(function (n) { n.classList.remove("mca-picked"); });
        card.classList.add("mca-picked");
      });
      sgrid.appendChild(card);
    });
    styleSec.appendChild(sgrid);
    styleSec.appendChild(el("div", "mca-hint",
      "스타일과 너비는 이미 표시된 이미지에도 즉시 반영됩니다."));
    body.appendChild(styleSec);

    /* 커스텀 키워드 매핑 */
    var kwSec = el("div", "mca-section");
    kwSec.appendChild(el("div", "mca-section-title", "커스텀 키워드 매핑"));
    kwSec.appendChild(el("div", "mca-hint",
      "키워드를 이미지 URL에 직접 연결합니다. 에셋 탐색보다 우선 적용되며, 모든 캐릭터에 공통입니다."));
    var kwList = el("div", "mca-kwlist");
    function drawKwList() {
      kwList.innerHTML = "";
      var keys = Object.keys(settings.customKeywords || {});
      if (keys.length === 0) {
        kwList.appendChild(el("div", "mca-hint", "등록된 매핑이 없습니다."));
        return;
      }
      keys.sort().forEach(function (k) {
        var row = el("div", "mca-kwrow");
        var thumb = document.createElement("img");
        thumb.className = "mca-kwthumb";
        thumb.src = settings.customKeywords[k];
        thumb.onerror = function () { this.style.visibility = "hidden"; };
        row.appendChild(thumb);
        row.appendChild(el("code", "mca-kwname", k));
        var delB = el("button", "mca-icon-btn");
        delB.innerHTML = ICONS.trash;
        delB.title = "매핑 삭제";
        delB.addEventListener("click", function () {
          delete settings.customKeywords[k];
          saveSettings();
          markRenderDirty();
          drawKwList();
        });
        row.appendChild(delB);
        kwList.appendChild(row);
      });
    }
    drawKwList();
    kwSec.appendChild(kwList);
    var addRow = el("div", "mca-row mca-wrap");
    var kwIn = el("input", "mca-input");
    kwIn.type = "text";
    kwIn.placeholder = "키워드 (예: happy)";
    kwIn.style.maxWidth = "160px";
    var urlIn = el("input", "mca-input");
    urlIn.type = "text";
    urlIn.placeholder = "이미지 URL";
    var addB = el("button", "mca-btn mca-btn-sm", "추가");
    addB.addEventListener("click", function () {
      var k = normKey(kwIn.value);
      var u = urlIn.value.trim();
      if (!k || !u) { toast("키워드와 URL을 모두 입력하세요.", "err"); return; }
      settings.customKeywords[k] = u;
      saveSettings();
      markRenderDirty();
      kwIn.value = "";
      urlIn.value = "";
      drawKwList();
    });
    addRow.appendChild(kwIn);
    addRow.appendChild(urlIn);
    addRow.appendChild(addB);
    kwSec.appendChild(addRow);
    body.appendChild(kwSec);
  }

  /* ── 도구 탭 ── */
  function renderToolsTab(body, chatInfo) {
    /* 페르소나 에셋 */
    var pSec = el("div", "mca-section");
    pSec.appendChild(el("div", "mca-section-title", "페르소나(공용) 에셋"));
    pSec.appendChild(el("div", "mca-hint",
      "캐릭터 에셋에서 키워드를 찾지 못하면 여기서 폴백 검색합니다. 모든 채팅에 공통 적용됩니다."));
    var pRow = el("div", "mca-row mca-wrap");
    var pUp = el("button", "mca-btn", "이미지 업로드");
    pUp.addEventListener("click", function () {
      pickFile("image/*", true, function (files) {
        uploadFiles(PERSONA_OWNER, files).then(function (c) {
          if (c > 0) {
            toast(c + "개 페르소나 에셋을 업로드했습니다.");
            markRenderDirty();
            renderToolsTab(clearBody(body), chatInfo);
          }
        });
      });
    });
    pRow.appendChild(pUp);
    var pZip = el("button", "mca-btn", "ZIP 업로드");
    pZip.addEventListener("click", function () {
      pickFile(".zip", false, function (files) {
        files[0].arrayBuffer().then(function (buf) {
          var entries = readZipEntries(buf);
          return Promise.all(entries.map(function (en) {
            return en.getBlob().then(function (blob) { return new File([blob], en.name); });
          }));
        }).then(function (fl) {
          return uploadFiles(PERSONA_OWNER, fl);
        }).then(function (c) {
          if (c > 0) {
            toast(c + "개 업로드 완료.");
            markRenderDirty();
            renderToolsTab(clearBody(body), chatInfo);
          }
        }).catch(function (e) { toast("ZIP 실패: " + e.message, "err"); });
      });
    });
    pRow.appendChild(pZip);
    pSec.appendChild(pRow);
    var pGrid = el("div", "mca-grid mca-grid-sm");
    pSec.appendChild(pGrid);
    listAssets(PERSONA_OWNER).then(function (assets) {
      if (assets.length === 0) {
        pGrid.appendChild(el("div", "mca-hint", "페르소나 에셋이 없습니다."));
        return;
      }
      assets.forEach(function (a) {
        var card = el("div", "mca-card");
        var img = document.createElement("img");
        img.className = "mca-thumb";
        img.loading = "lazy";
        img.src = a.url;
        card.appendChild(img);
        card.appendChild(el("div", "mca-card-name", a.filename));
        var acts = el("div", "mca-card-acts");
        var delB = el("button", "mca-icon-btn");
        delB.innerHTML = ICONS.trash;
        delB.title = "삭제";
        delB.addEventListener("click", function () {
          if (!window.confirm("'" + a.filename + "' 삭제?")) return;
          deleteAsset(PERSONA_OWNER, a.expression).then(function () {
            markRenderDirty();
            renderToolsTab(clearBody(body), chatInfo);
          });
        });
        acts.appendChild(delB);
        card.appendChild(acts);
        pGrid.appendChild(card);
      });
    });
    body.appendChild(pSec);

    /* 백업 & 내보내기 */
    var bSec = el("div", "mca-section");
    bSec.appendChild(el("div", "mca-section-title", "백업 & 내보내기"));
    var bRow = el("div", "mca-row mca-wrap");

    var zipExp = el("button", "mca-btn", "에셋 ZIP 내보내기");
    zipExp.addEventListener("click", function () {
      var charId = panelState.charId;
      if (!charId) { toast("캐릭터를 먼저 선택하세요 (에셋 탭).", "err"); return; }
      var owner = ownerFolderFor(charId);
      listAssets(owner).then(function (assets) {
        if (assets.length === 0) { toast("내보낼 에셋이 없습니다.", "err"); return; }
        toast(assets.length + "개 파일 수집 중…");
        return Promise.all(assets.map(function (a) {
          return fetch(a.url).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
            return { name: a.filename, u8: new Uint8Array(buf) };
          });
        })).then(function (files) {
          var nm = (chatInfoCache.names[charId] || charId).replace(/[\\/:*?"<>|]/g, "_");
          downloadBlob(buildZip(files), "assets-" + nm + ".zip");
        });
      }).catch(function (e) { toast("내보내기 실패: " + e.message, "err"); });
    });
    bRow.appendChild(zipExp);

    var copyPrompt = el("button", "mca-btn", "프롬프트 복사");
    copyPrompt.addEventListener("click", function () {
      var charId = panelState.charId;
      var work = charId
        ? activeAssetsOf(charId).then(function (assets) { return compilePrompt(charId, buildKeywordStrings(assets), "rp"); })
        : Promise.resolve(settings.imagePrompt);
      work.then(function (text) {
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () {
          toast("치환 완료된 프롬프트를 복사했습니다.");
        }).catch(function () { window.prompt("복사하세요:", text); });
      });
    });
    bRow.appendChild(copyPrompt);

    var expSet = el("button", "mca-btn", "설정 백업");
    expSet.addEventListener("click", function () {
      var blob = new Blob([JSON.stringify(settings, null, 2)], { type: "application/json" });
      downloadBlob(blob, "character-assets-settings.json");
    });
    bRow.appendChild(expSet);

    var impSet = el("button", "mca-btn", "설정 복원");
    impSet.addEventListener("click", function () {
      pickFile(".json", false, function (files) {
        files[0].text().then(function (txt) {
          var data = JSON.parse(txt);
          if (!data || typeof data !== "object") throw new Error("형식 오류");
          deepMergeSettings(data);
          normalizeSettings();
          saveSettings();
          toast("설정을 복원했습니다.");
          renderToolsTab(clearBody(body), chatInfo);
        }).catch(function (e) { toast("복원 실패: " + e.message, "err"); });
      });
    });
    bRow.appendChild(impSet);
    bSec.appendChild(bRow);
    body.appendChild(bSec);

    /* 사용 가이드 */
    var gSec = el("div", "mca-section");
    var det = document.createElement("details");
    var sum = document.createElement("summary");
    sum.className = "mca-section-title";
    sum.textContent = "사용 가이드";
    det.appendChild(sum);
    var guide = el("div", "mca-guide");
    [
      "1) 채팅을 열고 [에셋] 탭에서 이미지를 업로드합니다. (ZIP·드래그앤드롭 가능)",
      "2) [프롬프트] 탭에서 프리셋을 고르고 저장하면, 확장이 AI에게 키워드 목록과 삽입 규칙을 주입합니다. 채팅마다 RP/Convo 모드를 고를 수 있고, 주입 위치·깊이도 바꿀 수 있습니다.",
      "3) AI가 {{img::파일명.ext}} 형식으로 출력하면 내장 렌더러가 즉시 이미지로 표시합니다. ([img:…], <img:…>로 살짝 틀려도 렌더됩니다)",
      "4) 그룹챗: '이름:' 화자를 자동 감지해 그 캐릭터의 에셋을 우선 사용하고, {{img::캐릭터명::키워드.ext}}로 명시 지정도 가능합니다.",
      "5) [표시] 탭에서 스타일·최대 너비·클릭 확대·랜덤 에셋을 설정합니다. 스타일 변경은 즉시 반영됩니다.",
      "6) 파일명 규칙: joy.png / joy_1.png·joy-2.png(변형) — 랜덤 에셋을 켜면 AI에게는 joy만 전달됩니다. happy가 없으면 smile 같은 동의어로도 매칭됩니다.",
      "※ 에셋은 실리태번 data/<사용자>/characters/<캐릭터명>/ca_assets 폴더에, 설정은 실리태번 설정에 저장됩니다. 캐릭터 이름을 바꾸면 에셋 폴더도 직접 옮겨야 합니다.",
    ].forEach(function (line) { guide.appendChild(el("p", null, line)); });
    det.appendChild(guide);
    gSec.appendChild(det);
    body.appendChild(gSec);
  }

  /* ── 갤러리 모달 + 라이트박스 ── */
  var galleryState = { size: "m", multi: false, sel: {} };

  function openGallery(charId) {
    var old = document.getElementById("mca-gallery");
    if (old) old.remove();
    var owner = ownerFolderFor(charId);
    var cfg = charCfg(charId);
    var linked = !!cfg.linkedCharacter;

    var modal = el("div");
    modal.id = "mca-gallery";
    var inner = el("div", "mca-gallery-inner");
    modal.appendChild(inner);
    modal.addEventListener("click", function (e) { if (e.target === modal) modal.remove(); });

    var head = el("div", "mca-row mca-wrap mca-gallery-head");
    head.appendChild(el("span", "mca-section-title", "갤러리 — " + (chatInfoCache.names[charId] || charId)));
    var sizes = el("div", "mca-seg");
    [["s", "S"], ["m", "M"], ["l", "L"]].forEach(function (sz) {
      var b = el("button", "mca-seg-btn" + (galleryState.size === sz[0] ? " mca-seg-on" : ""), sz[1]);
      b.addEventListener("click", function () {
        galleryState.size = sz[0];
        modal.remove();
        openGallery(charId);
      });
      sizes.appendChild(b);
    });
    head.appendChild(sizes);
    var search = el("input", "mca-input mca-input-search");
    search.type = "search";
    search.placeholder = "검색…";
    head.appendChild(search);
    var multiBtn = el("button", "mca-btn mca-btn-sm" + (galleryState.multi ? " mca-btn-on" : ""), "다중 선택");
    head.appendChild(multiBtn);
    var delBtn = el("button", "mca-btn mca-btn-sm mca-btn-danger", "삭제");
    delBtn.style.display = galleryState.multi ? "" : "none";
    delBtn.disabled = linked;
    head.appendChild(delBtn);
    var closeB = el("button", "mca-btn mca-btn-sm", "✕");
    closeB.addEventListener("click", function () { modal.remove(); });
    head.appendChild(closeB);
    inner.appendChild(head);

    var grid = el("div", "mca-gallery-grid mca-gsize-" + galleryState.size);
    inner.appendChild(grid);
    uiRoot().appendChild(modal);

    var assets = [];
    function draw() {
      grid.innerHTML = "";
      var q = normKey(search.value);
      assets.filter(function (a) { return !q || normKey(a.filename).indexOf(q) !== -1; }).forEach(function (a) {
        var cell = el("div", "mca-gcell" + (galleryState.sel[a.filename] ? " mca-gsel" : ""));
        var img = document.createElement("img");
        img.loading = "lazy";
        img.src = a.url;
        img.alt = a.filename;
        cell.appendChild(img);
        cell.appendChild(el("div", "mca-gname", a.filename));
        cell.addEventListener("click", function () {
          if (galleryState.multi) {
            galleryState.sel[a.filename] = !galleryState.sel[a.filename];
            cell.classList.toggle("mca-gsel");
            var cnt = Object.keys(galleryState.sel).filter(function (k) { return galleryState.sel[k]; }).length;
            delBtn.textContent = cnt > 0 ? "삭제 (" + cnt + ")" : "삭제";
          } else {
            openLightbox(assets, assets.indexOf(a));
          }
        });
        grid.appendChild(cell);
      });
    }
    search.addEventListener("input", draw);
    multiBtn.addEventListener("click", function () {
      galleryState.multi = !galleryState.multi;
      galleryState.sel = {};
      multiBtn.classList.toggle("mca-btn-on", galleryState.multi);
      delBtn.style.display = galleryState.multi ? "" : "none";
      delBtn.textContent = "삭제";
      draw();
    });
    delBtn.addEventListener("click", function () {
      var names = Object.keys(galleryState.sel).filter(function (k) { return galleryState.sel[k]; });
      if (names.length === 0) return;
      if (!window.confirm(names.length + "개를 삭제할까요?")) return;
      var byName = {};
      assets.forEach(function (a) { byName[a.filename] = a; });
      names.reduce(function (p, nm) {
        return p.then(function () {
          var a = byName[nm];
          return a ? deleteAsset(owner, a.expression).catch(function () {}) : null;
        });
      }, Promise.resolve()).then(function () {
        galleryState.sel = {};
        markRenderDirty();
        syncCharEntry(charId, chatInfoCache.names[charId]);
        modal.remove();
        openGallery(charId);
        toast(names.length + "개를 삭제했습니다.");
      });
    });

    listAssets(owner).then(function (list) {
      assets = list;
      draw();
    });
  }

  function openLightbox(assets, index) {
    var old = document.getElementById("mca-lightbox");
    if (old) old.remove();
    var lb = el("div");
    lb.id = "mca-lightbox";
    var img = document.createElement("img");
    img.className = "mca-lb-img";
    var caption = el("div", "mca-lb-caption");
    var prev = el("button", "mca-lb-nav mca-lb-prev", "←");
    var next = el("button", "mca-lb-nav mca-lb-next", "→");
    var close = el("button", "mca-lb-close", "✕");
    lb.appendChild(img);
    lb.appendChild(caption);
    lb.appendChild(prev);
    lb.appendChild(next);
    lb.appendChild(close);
    var cur = index;
    function show(i) {
      cur = (i + assets.length) % assets.length;
      img.src = assets[cur].url;
      caption.textContent = assets[cur].filename + " (" + (cur + 1) + "/" + assets.length + ")";
    }
    show(cur);
    prev.addEventListener("click", function (e) { e.stopPropagation(); show(cur - 1); });
    next.addEventListener("click", function (e) { e.stopPropagation(); show(cur + 1); });
    close.addEventListener("click", function () { cleanup(); });
    lb.addEventListener("click", function (e) { if (e.target === lb) cleanup(); });
    function onKey(e) {
      if (e.key === "ArrowLeft") show(cur - 1);
      else if (e.key === "ArrowRight") show(cur + 1);
      else if (e.key === "Escape") cleanup();
    }
    function cleanup() {
      document.removeEventListener("keydown", onKey);
      lb.remove();
    }
    document.addEventListener("keydown", onKey);
    uiRoot().appendChild(lb);
  }

  /* ── 이름 정돈 (Smart Rename) ── */
  function smartRenameOne(name, opts) {
    var lastDot = name.lastIndexOf(".");
    var stem = lastDot > 0 ? name.substring(0, lastDot) : name;
    var ext = lastDot > 0 ? name.substring(lastDot) : "";
    if (opts.spaces) stem = stem.replace(/\s+/g, "_");
    if (opts.special) stem = stem.replace(/[^\w가-힣ㄱ-ㅎㅏ-ㅣ_\-.]/g, "");
    if (opts.dots) stem = stem.replace(/\./g, "_");
    if (opts.numSuffix) stem = stem.replace(/([^\d_])(\d+)$/, "$1_$2");
    if (opts.underscores) stem = stem.replace(/_+/g, "_").replace(/^_+|_+$/g, "");
    if (opts.lower) stem = stem.toLowerCase();
    return stem + ext;
  }

  function openSmartRename(charId, panel, chatInfo) {
    var owner = ownerFolderFor(charId);
    var old = document.getElementById("mca-rename");
    if (old) old.remove();

    var modal = el("div");
    modal.id = "mca-rename";
    var inner = el("div", "mca-gallery-inner mca-rename-inner");
    modal.appendChild(inner);
    modal.addEventListener("click", function (e) { if (e.target === modal) modal.remove(); });
    inner.appendChild(el("div", "mca-section-title", "이름 정돈 (Smart Rename)"));

    var opts = { spaces: true, special: false, underscores: true, lower: false, dots: false, numSuffix: false };
    var optDefs = [
      ["spaces", "공백 → 언더바(_)"],
      ["special", "특수문자 제거 (알파벳·숫자·한글·_·- 외)"],
      ["underscores", "언더바 정리 (연속/앞뒤 제거)"],
      ["lower", "소문자로 변환"],
      ["dots", "점(.) → 언더바 (name.1 → name_1)"],
      ["numSuffix", "이름숫자 → 이름_숫자 (angry1 → angry_1)"],
    ];
    var preview = el("div", "mca-rename-preview");
    var assets = [];

    function plans() {
      return assets.map(function (a) {
        var to = smartRenameOne(a.filename, opts);
        return { from: a, toName: to, changed: to !== a.filename };
      }).filter(function (p) { return p.changed; });
    }

    function drawPreview() {
      preview.innerHTML = "";
      var ps = plans();
      if (ps.length === 0) {
        preview.appendChild(el("div", "mca-hint", "변경될 파일이 없습니다."));
        return;
      }
      ps.slice(0, 60).forEach(function (p) {
        var r = el("div", "mca-rename-row");
        r.appendChild(el("span", "mca-rename-from", p.from.filename));
        r.appendChild(el("span", "mca-rename-arrow", "→"));
        r.appendChild(el("span", "mca-rename-to", p.toName));
        preview.appendChild(r);
      });
      if (ps.length > 60) preview.appendChild(el("div", "mca-hint", "… 외 " + (ps.length - 60) + "개"));
    }

    optDefs.forEach(function (d) {
      var row = el("div", "mca-row");
      row.appendChild(mkCheckbox(opts[d[0]], function (v) { opts[d[0]] = v; drawPreview(); }));
      row.appendChild(el("span", "mca-label", d[1]));
      inner.appendChild(row);
    });
    inner.appendChild(preview);

    var btnRow = el("div", "mca-row");
    var applyBtn = el("button", "mca-btn", "적용");
    applyBtn.addEventListener("click", function () {
      var ps = plans();
      if (ps.length === 0) { modal.remove(); return; }
      if (!window.confirm(ps.length + "개 파일명을 변경할까요?")) return;
      applyBtn.disabled = true;
      ps.reduce(function (pr, p) {
        return pr.then(function () {
          var newStem = p.toName.replace(/\.[^.]+$/, "");
          return fetch(p.from.url).then(function (r) { return r.blob(); }).then(function (blob) {
            return fileToDataUrl(blob);
          }).then(function (dataUrl) {
            return uploadAsset(owner, normalizeExpression(newStem), dataUrl);
          }).then(function () {
            return deleteAsset(owner, p.from.expression);
          }).catch(function () {});
        });
      }, Promise.resolve()).then(function () {
        toast(ps.length + "개 이름을 정돈했습니다.");
        markRenderDirty();
        syncCharEntry(charId, chatInfoCache.names[charId]);
        modal.remove();
        renderPanel(panel, chatInfo);
      });
    });
    btnRow.appendChild(applyBtn);
    var cancelBtn = el("button", "mca-btn", "취소");
    cancelBtn.addEventListener("click", function () { modal.remove(); });
    btnRow.appendChild(cancelBtn);
    inner.appendChild(btnRow);

    uiRoot().appendChild(modal);
    listAssets(owner).then(function (list) {
      assets = list;
      drawPreview();
    });
  }

  /* ═══════════════════ ST 메뉴 (마법봉 메뉴 + 확장 설정 칸) ═══════════════════ */
  function injectToolbar() {
    var menu = document.getElementById("extensionsMenu");
    if (menu && !document.getElementById("mca-wand-btn")) {
      var item = el("div", "list-group-item flex-container flexGap5 interactable");
      item.id = "mca-wand-btn";
      item.tabIndex = 0;
      item.title = "캐릭터 에셋";
      var ic = el("div", "fa-solid fa-images extensionsMenuExtensionButton");
      item.appendChild(ic);
      item.appendChild(el("span", null, "캐릭터 에셋"));
      item.addEventListener("click", function () {
        openPanel();
        try {
          var m = document.getElementById("extensionsMenu");
          if (m && window.jQuery) window.jQuery(m).fadeOut(150);
        } catch (e) {}
      });
      menu.appendChild(item);
    }
    var host = document.getElementById("extensions_settings2") || document.getElementById("extensions_settings");
    if (host && !document.getElementById("mca-st-settings")) {
      var wrap = el("div", "mca-st-settings");
      wrap.id = "mca-st-settings";
      wrap.innerHTML =
        '<div class="inline-drawer">' +
        '<div class="inline-drawer-toggle inline-drawer-header"><b>캐릭터 에셋</b>' +
        '<div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>' +
        '<div class="inline-drawer-content">' +
        '<div class="flex-container flexGap5 alignItemsCenter">' +
        '<label class="checkbox_label"><input type="checkbox" id="mca-st-enabled"><span>켜기</span></label>' +
        '<div class="menu_button menu_button_icon" id="mca-st-open"><i class="fa-solid fa-images"></i><span>패널 열기</span></div>' +
        '</div>' +
        '<small>마법봉(🪄) 메뉴의 「캐릭터 에셋」으로도 열 수 있어요.</small>' +
        '</div></div>';
      host.appendChild(wrap);
      var chk = wrap.querySelector("#mca-st-enabled");
      chk.checked = !!settings.enabled;
      chk.addEventListener("change", function () {
        settings.enabled = chk.checked;
        saveSettings();
        if (settings.enabled) syncChatEntries().catch(function () {});
        else clearInjection();
        markRenderDirty();
        scheduleRender();
      });
      wrap.querySelector("#mca-st-open").addEventListener("click", openPanel);
    }
  }

  /* ═══════════════════ 초기화 ═══════════════════ */
  var renderInterval = null;
  var mutationObserver = null;

  function onChatChanged() {
    markRenderDirty();
    injectDirty = true;
    promptCache = {};
    if (settings.enabled) syncChatEntries().catch(function () {});
    else clearInjection();
    // 열려 있는 패널은 새 채팅 기준으로 다시 그림
    if (document.getElementById("mca-panel")) openPanel();
    setTimeout(scheduleRender, 300);
  }

  function onGenComplete() {
    stGenerating = false;
    markRenderDirty();
    setTimeout(scheduleRender, 50);
  }

  function rebindObserver() {
    if (mutationObserver) { try { mutationObserver.disconnect(); } catch (e) {} }
    mutationObserver = new MutationObserver(function () { scheduleRender(); });
    mutationObserver.observe(observeTarget(), { childList: true, subtree: true, characterData: true });
  }

  function init() {
    loadFromServer().then(function () {
      applyStyleVars();
      injectToolbar();
      rebindObserver();
      if (activeChatId()) syncChatEntries().catch(function () {});
      scheduleRender();
    });

    renderInterval = setInterval(scheduleRender, 4000);

    var c = ctx();
    var es = c && c.eventSource;
    var et = c && c.eventTypes ? c.eventTypes : (c && c.event_types) || {};
    if (es && et) {
      var on = function (name, fn) { if (et[name]) es.on(et[name], fn); };
      on("CHAT_CHANGED", onChatChanged);
      on("GENERATION_STARTED", function (type, opts, dryRun) { if (!dryRun) stGenerating = true; });
      on("GENERATION_ENDED", onGenComplete);
      on("GENERATION_STOPPED", onGenComplete);
      on("MESSAGE_RECEIVED", function () { markRenderDirty(); });
      ["CHARACTER_MESSAGE_RENDERED", "USER_MESSAGE_RENDERED", "MESSAGE_UPDATED", "MESSAGE_EDITED",
        "MESSAGE_SWIPED", "MORE_MESSAGES_LOADED", "MESSAGE_DELETED"].forEach(function (n) {
        on(n, function () { setTimeout(scheduleRender, 30); });
      });
      on("CHARACTER_EDITED", function () { injectDirty = true; markRenderDirty(); });
      on("GROUP_UPDATED", function () { injectDirty = true; markRenderDirty(); });
    }
    console.info("[CharacterAssets] v2.0 (SillyTavern) 초기화 완료");
  }

  /* ST는 확장 스크립트를 앱 준비 후 불러오지만, 혹시 몰라 APP_READY도 기다림 */
  (function boot() {
    var c = ctx();
    if (!c) { setTimeout(boot, 500); return; }
    var started = false;
    var go = function () { if (started) return; started = true; init(); };
    try {
      var et = c.eventTypes || c.event_types;
      if (c.eventSource && et && et.APP_READY) c.eventSource.once ? c.eventSource.once(et.APP_READY, go) : c.eventSource.on(et.APP_READY, go);
    } catch (e) {}
    if (document.getElementById("extensionsMenu") || document.readyState === "complete") setTimeout(go, 800);
    else setTimeout(go, 3000);
  })();
})();

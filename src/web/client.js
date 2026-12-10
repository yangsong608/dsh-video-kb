window.__ModuleLoader__.load({
	id: "dsh-video-kb",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		const inject = ["slots"];

		const COMPANION_ID = "vkb-chat-companion";
		const STYLE_ID = "vkb-chat-companion-style";
		const PIN_KEY = "dsh_vkb_companion_pinned";
		const ENABLED_KEY = "dsh_vkb_companion_enabled";
		const WIDTH_KEY = "dsh_vkb_companion_width";

		function isCompanionEnabled() {
			try { return localStorage.getItem(ENABLED_KEY) !== "0"; } catch { return true; }
		}

		function esc(s) {
			return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
		}

		function findMainChatInput() {
			const root = document.getElementById(COMPANION_ID);
			const candidates = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).filter((el) => {
				if (root && root.contains(el)) return false;
				const rect = el.getBoundingClientRect();
				if (rect.width < 120 || rect.height < 20) return false;
				const style = window.getComputedStyle(el);
				if (style.display === "none" || style.visibility === "hidden") return false;
				return true;
			});
			if (!candidates.length) return null;
			// Prefer the lowest visible input box on the page (typical chat composer)
			candidates.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
			return candidates[0];
		}

		function setInputValueCompat(el, text) {
			if (!el) return false;
			try {
				el.focus();
				if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
					const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
					const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
					if (setter) setter.call(el, text);
					else el.value = text;
					el.dispatchEvent(new Event("input", { bubbles: true }));
					el.dispatchEvent(new Event("change", { bubbles: true }));
					return true;
				}
				if (el.isContentEditable) {
					el.textContent = text;
					el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
					return true;
				}
			} catch {
				return false;
			}
			return false;
		}

		function mountKnowledgeCompanion() {
			if (typeof document === "undefined") return () => {};
			if (document.getElementById(COMPANION_ID)) return () => {};

			const styleEl = document.createElement("style");
			styleEl.id = STYLE_ID;
			styleEl.textContent = [
				`#${COMPANION_ID}{position:fixed;top:64px;right:14px;z-index:99980;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#e2e8f0;pointer-events:none;}`,
				`#${COMPANION_ID}.vkb-hidden{display:none!important;}`,
				`#${COMPANION_ID} .vkb-pill{pointer-events:auto;display:flex;align-items:center;gap:6px;padding:8px 12px;border-radius:999px;background:rgba(15,23,42,0.92);border:1px solid rgba(129,140,248,0.45);box-shadow:0 8px 24px rgba(0,0,0,0.35);cursor:pointer;font-size:12.5px;font-weight:600;color:#e2e8f0;backdrop-filter:blur(10px);transition:transform .15s,border-color .15s;}`,
				`#${COMPANION_ID} .vkb-pill:hover{transform:translateY(-1px);border-color:#818cf8;}`,
				`#${COMPANION_ID} .vkb-badge{background:#6366f1;color:#fff;font-size:11px;padding:1px 7px;border-radius:999px;font-weight:700;}`,
				`#${COMPANION_ID} .vkb-drawer{position:relative;pointer-events:auto;width:340px;min-width:280px;max-width:min(640px,85vw);max-height:calc(100vh - 96px);display:flex;flex-direction:column;border-radius:12px;background:rgba(13,18,34,0.96);border:1px solid rgba(129,140,248,0.32);box-shadow:0 16px 44px rgba(0,0,0,0.48);backdrop-filter:blur(12px);overflow:hidden;}`,
				`#${COMPANION_ID} .vkb-resizer{position:absolute;top:0;left:0;bottom:0;width:6px;cursor:ew-resize;z-index:10;background:transparent;transition:background .15s;}`,
				`#${COMPANION_ID} .vkb-resizer:hover,#${COMPANION_ID} .vkb-resizer.dragging{background:rgba(129,140,248,0.55);}`,
				`#${COMPANION_ID} .vkb-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid rgba(148,163,184,0.18);background:rgba(30,41,59,0.55);}`,
				`#${COMPANION_ID} .vkb-btn{border:1px solid rgba(148,163,184,0.28);background:rgba(30,41,59,0.75);color:#e2e8f0;border-radius:6px;padding:3px 8px;font-size:11.5px;cursor:pointer;}`,
				`#${COMPANION_ID} .vkb-btn:hover{border-color:#818cf8;color:#fff;}`,
				`#${COMPANION_ID} .vkb-btn.active,#${COMPANION_ID} .vkb-btn.primary{background:#4f46e5;border-color:#6366f1;color:#fff;}`,
				`#${COMPANION_ID} .vkb-search{padding:8px 10px;border-bottom:1px solid rgba(148,163,184,0.14);display:flex;gap:6px;}`,
				`#${COMPANION_ID} .vkb-search input{flex:1;background:rgba(15,23,42,0.85);border:1px solid rgba(148,163,184,0.25);border-radius:7px;padding:6px 9px;color:#f1f5f9;font-size:12px;outline:none;}`,
				`#${COMPANION_ID} .vkb-search input:focus{border-color:#818cf8;}`,
				`#${COMPANION_ID} .vkb-body{overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:10px;font-size:12px;line-height:1.5;}`,
				`#${COMPANION_ID} .vkb-sec-title{font-size:11px;font-weight:700;color:#94a3b8;letter-spacing:.03em;text-transform:uppercase;margin-bottom:2px;}`,
				`#${COMPANION_ID} .vkb-card{padding:8px 10px;border-radius:8px;background:rgba(30,41,59,0.55);border:1px solid rgba(148,163,184,0.18);display:flex;flex-direction:column;gap:4px;}`,
				`#${COMPANION_ID} .vkb-card.sug{border-color:rgba(129,140,248,0.4);background:rgba(79,70,229,0.14);cursor:pointer;}`,
				`#${COMPANION_ID} .vkb-card.sug:hover{border-color:#818cf8;background:rgba(79,70,229,0.24);}`,
				`#${COMPANION_ID} .vkb-meta{font-size:11px;color:#94a3b8;}`,
				`#${COMPANION_ID} .vkb-toast{padding:6px 10px;font-size:11.5px;color:#86efac;background:rgba(22,101,52,0.35);border-top:1px solid rgba(74,222,128,0.25);text-align:center;}`,
			].join("\n");
			document.head.appendChild(styleEl);

			const root = document.createElement("div");
			root.id = COMPANION_ID;
			document.body.appendChild(root);

			let pinned = false;
			let drawerWidth = 340;
			try {
				pinned = localStorage.getItem(PIN_KEY) === "1";
				const savedW = Number(localStorage.getItem(WIDTH_KEY));
				if (Number.isFinite(savedW) && savedW >= 280 && savedW <= 640) drawerWidth = savedW;
			} catch { /* ignore */ }
			let expanded = pinned;
			let lastQuery = "";
			let lastData = null;
			let debounceTimer = null;
			let toastMsg = "";
			let toastTimer = null;

			function showToast(msg) {
				toastMsg = msg;
				render();
				if (toastTimer) clearTimeout(toastTimer);
				toastTimer = setTimeout(() => { toastMsg = ""; render(); }, 2400);
			}

			async function fetchSuggest(query) {
				const q = String(query || "").trim();
				if (q.length < 2) return;
				lastQuery = q;
				try {
					const resp = await fetch("/api/video-kb/companion/suggest", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ query: q, limit: 3 }),
					});
					if (!resp.ok) return;
					const data = await resp.json();
					if (data && data.ok) {
						lastData = data;
						render();
					}
				} catch {
					/* ignore transient network errors */
				}
			}

			function insertIntoChat(text) {
				const el = findMainChatInput();
				if (el && setInputValueCompat(el, text)) {
					showToast("✅ 已填入对话框（请确认后按回车发送）");
				} else if (navigator.clipboard) {
					navigator.clipboard.writeText(text).then(
						() => showToast("📋 未检测到输入框，已复制到剪贴板"),
						() => showToast("请先点击对话输入框后再试"),
					);
				}
			}

			async function installDraftSkill(skillId, insertText) {
				try {
					const resp = await fetch("/api/video-kb/skills/" + encodeURIComponent(skillId) + "/install", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: "{}",
					});
					const data = await resp.json();
					if (data.ok) {
						showToast("🚀 Skill 已安装到 ~/.dsh/skills/！");
						if (insertText) insertIntoChat(insertText);
						if (lastQuery) fetchSuggest(lastQuery);
					} else {
						showToast("⚠️ " + (data.error?.message || "安装失败"));
					}
				} catch {
					showToast("⚠️ 安装请求失败");
				}
			}

			function render() {
				const hitCount = lastData
					? (lastData.notes?.length || 0) + (lastData.skills?.length || 0) + (lastData.wikis?.length || 0)
					: 0;

				if (!expanded) {
					root.innerHTML = `<button class="vkb-pill" data-act="open" title="展开多媒体知识伴侣（实时检索笔记与 Skill）">📚 知识伴侣${hitCount > 0 ? `<span class="vkb-badge">${hitCount}</span>` : ""}</button>`;
					return;
				}

				const sugs = lastData?.suggestions || [];
				const skills = lastData?.skills || [];
				const wikis = lastData?.wikis || [];
				const notes = lastData?.notes || [];
				const topicDocs = lastData?.topicDocs || [];
				const learningHints = lastData?.learningHints || [];

				root.innerHTML = `
					<div class="vkb-drawer" style="width:${drawerWidth}px;">
						<div class="vkb-resizer" id="vkbCompResizer" title="左右拖拽调整面板宽度"></div>
						<div class="vkb-head">
							<strong style="font-size:12.5px;">📚 多媒体知识伴侣</strong>
							<div style="display:flex;gap:4px;">
								<button class="vkb-btn ${pinned ? "active" : ""}" data-act="pin" title="固定展开状态">${pinned ? "📌 已固定" : "📌 固定"}</button>
								<button class="vkb-btn" data-act="close" title="收起为边缘小胶囊">收起</button>
								<button class="vkb-btn" data-act="disable" title="彻底关闭悬浮面板（可在多媒体知识库顶栏或设置中重新开启）">关闭</button>
							</div>
						</div>
						<div class="vkb-search">
							<input id="vkbCompInput" placeholder="输入关键词或直接打字自动匹配..." value="${esc(lastQuery)}" />
							<button class="vkb-btn primary" data-act="search">搜</button>
						</div>
						<div class="vkb-body">
							${!lastData ? `<div class="vkb-meta" style="text-align:center;padding:18px 8px;">在左侧 DSH 对话框输入问题时，这里会自动检索你的正式知识库、常青 Wiki 与 Agent Skill，并给出操作建议。</div>` : `
								${sugs.length ? `
									<div>
										<div class="vkb-sec-title">💡 操作建议（点击填入输入框，不自动发送）</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${sugs.map((s, idx) => `
												<div class="vkb-card sug" data-act="sug" data-idx="${idx}">
													<div style="font-weight:650;color:#c7d2fe;">${esc(s.label)}</div>
													<div class="vkb-meta">${esc(s.description)}</div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
								${skills.length ? `
									<div>
										<div class="vkb-sec-title">🧪 匹配 Agent Skill (${skills.length})</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${skills.map((sk, idx) => `
												<div class="vkb-card">
													<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
														<strong style="color:#f8fafc;">${esc(sk.name)}</strong>
														<span class="vkb-meta">${sk.status === "installed" ? "✅ 已安装" : "📝 草稿"}</span>
													</div>
													<div class="vkb-meta">${esc(sk.description)}</div>
													<div style="display:flex;gap:6px;margin-top:3px;">
														${sk.status === "installed"
															? `<button class="vkb-btn primary" data-act="use-skill" data-idx="${idx}">⚡ 填入调用指令</button>`
															: `<button class="vkb-btn primary" data-act="inst-skill" data-idx="${idx}">🚀 一键安装并使用</button>`}
													</div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
								${wikis.length ? `
									<div>
										<div class="vkb-sec-title">📖 常青主题 Wiki (${wikis.length})</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${wikis.map((w, idx) => `
												<div class="vkb-card">
													<strong style="color:#fcd34d;">${esc(w.entityName)}（${w.sourceCount} 篇汇聚）</strong>
													<div class="vkb-meta">${esc(w.excerpt)}</div>
													<div><button class="vkb-btn" data-act="use-wiki" data-idx="${idx}">➕ 引用综述到对话</button></div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
								${topicDocs.length ? `
									<div>
										<div class="vkb-sec-title">🧭 专题专业文档 (${topicDocs.length})</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${topicDocs.map((td, idx) => `
												<div class="vkb-card">
													<strong style="color:#a5b4fc;">${esc(td.title)}</strong>
													<div class="vkb-meta">专题：${esc(td.topicName)} · ${esc(td.excerpt)}</div>
													<div><button class="vkb-btn" data-act="use-tdoc" data-idx="${idx}">➕ 引用专题文档</button></div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
								${learningHints.length ? `
									<div>
										<div class="vkb-sec-title">🎓 学习库提醒 (${learningHints.length})</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${learningHints.map((lh, idx) => `
												<div class="vkb-card">
													<strong style="color:#fde68a;">${esc(lh.title)}</strong>
													<div class="vkb-meta">${esc(lh.topicName)} · ${esc(lh.detail)}</div>
													<div><button class="vkb-btn" data-act="use-lhint" data-idx="${idx}">➕ 请 AI 针对讲解</button></div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
								${notes.length ? `
									<div>
										<div class="vkb-sec-title">📚 相关正式库笔记 (${notes.length})</div>
										<div style="display:flex;flex-direction:column;gap:6px;">
											${notes.map((n, idx) => `
												<div class="vkb-card">
													<div style="display:flex;justify-content:space-between;gap:6px;">
														<strong style="color:#f1f5f9;">${esc(n.title)}</strong>
														<span class="vkb-meta" style="white-space:nowrap;">⭐${n.qualityScore} · ${esc(n.valueTier)}</span>
													</div>
													<div class="vkb-meta">${esc(n.summary)}</div>
													${n.pitfalls?.length ? `<div class="vkb-meta" style="color:#fca5a5;">⚠️ 避坑：${esc(n.pitfalls[0])}</div>` : ""}
													<div><button class="vkb-btn" data-act="use-note" data-idx="${idx}">➕ 引用到对话</button></div>
												</div>
											`).join("")}
										</div>
									</div>
								` : ""}
							`}
						</div>
						${toastMsg ? `<div class="vkb-toast">${esc(toastMsg)}</div>` : ""}
					</div>
				`;
			}

			const onRootClick = (e) => {
				const btn = e.target.closest("[data-act]");
				if (!btn) return;
				const act = btn.getAttribute("data-act");
				const idx = Number(btn.getAttribute("data-idx") || "0");
				if (act === "open") { expanded = true; render(); return; }
				if (act === "close") { expanded = false; pinned = false; try { localStorage.setItem(PIN_KEY, "0"); } catch {} render(); return; }
				if (act === "disable") {
					expanded = false;
					pinned = false;
					try {
						localStorage.setItem(PIN_KEY, "0");
						localStorage.setItem(ENABLED_KEY, "0");
					} catch {}
					root.classList.add("vkb-hidden");
					return;
				}
				if (act === "pin") { pinned = !pinned; try { localStorage.setItem(PIN_KEY, pinned ? "1" : "0"); } catch {} render(); return; }
				if (act === "search") {
					const inp = root.querySelector("#vkbCompInput");
					if (inp) fetchSuggest(inp.value);
					return;
				}
				if (act === "sug" && lastData?.suggestions?.[idx]) {
					const sug = lastData.suggestions[idx];
					if (sug.kind === "install-skill" && sug.skillId) {
						installDraftSkill(sug.skillId, sug.insertText);
					} else {
						insertIntoChat(sug.insertText);
					}
					return;
				}
				if (act === "use-skill" && lastData?.skills?.[idx]) {
					const sk = lastData.skills[idx];
					insertIntoChat(`请使用我已安装的「${sk.name}」Skill（${sk.slug}）来协助完成：${lastQuery}`);
					return;
				}
				if (act === "inst-skill" && lastData?.skills?.[idx]) {
					const sk = lastData.skills[idx];
					installDraftSkill(sk.id, `请使用「${sk.name}」Skill（${sk.slug}）来协助完成：${lastQuery}`);
					return;
				}
				if (act === "use-wiki" && lastData?.wikis?.[idx]) {
					const wk = lastData.wikis[idx];
					insertIntoChat(`请参考我多媒体知识库中关于「${wk.entityName}」的常青 Wiki 总结来回答：${lastQuery}`);
					return;
				}
				if (act === "use-tdoc" && lastData?.topicDocs?.[idx]) {
					const td = lastData.topicDocs[idx];
					insertIntoChat(`${lastQuery}\n\n【参考我专题库文档《${td.title}》】：\n${td.excerpt}`);
					return;
				}
				if (act === "use-lhint" && lastData?.learningHints?.[idx]) {
					const lh = lastData.learningHints[idx];
					insertIntoChat(`请结合我在学习库「${lh.topicName}」中的${lh.kind === "wrong-question" ? "薄弱错题" : "待学任务"}（${lh.title}：${lh.detail}），为我深入讲解：${lastQuery}`);
					return;
				}
				if (act === "use-note" && lastData?.notes?.[idx]) {
					const n = lastData.notes[idx];
					const snippet = `${lastQuery}\n\n【参考我知识库笔记《${n.title}》】：\n${n.summary}${n.actionableSteps?.length ? "\n步骤：" + n.actionableSteps.join("；") : ""}${n.pitfalls?.length ? "\n避坑：" + n.pitfalls.join("；") : ""}`;
					insertIntoChat(snippet);
				}
			};
			const onPointerDown = (e) => {
				const handle = e.target.closest("#vkbCompResizer");
				if (!handle) return;
				const drawer = root.querySelector(".vkb-drawer");
				if (!drawer) return;
				e.preventDefault();
				handle.classList.add("dragging");
				try { handle.setPointerCapture(e.pointerId); } catch {}
				const startX = e.clientX;
				const startW = drawer.getBoundingClientRect().width;
				const onMove = (ev) => {
					const nextW = Math.round(Math.min(640, Math.max(280, startW + (startX - ev.clientX))));
					drawerWidth = nextW;
					drawer.style.width = `${nextW}px`;
				};
				const onUp = () => {
					handle.classList.remove("dragging");
					try { localStorage.setItem(WIDTH_KEY, String(drawerWidth)); } catch {}
					handle.removeEventListener("pointermove", onMove);
					handle.removeEventListener("pointerup", onUp);
					handle.removeEventListener("pointercancel", onUp);
				};
				handle.addEventListener("pointermove", onMove);
				handle.addEventListener("pointerup", onUp);
				handle.addEventListener("pointercancel", onUp);
			};

			root.addEventListener("pointerdown", onPointerDown);
			root.addEventListener("click", onRootClick);

			const onRootKeydown = (e) => {
				if (e.key === "Enter" && e.target && e.target.id === "vkbCompInput") {
					fetchSuggest(e.target.value);
				}
			};
			root.addEventListener("keydown", onRootKeydown);

			// Listen to main DSH chat composer input (strictly excluding #vkb-chat-companion itself)
			const onGlobalInput = (e) => {
				if (!isCompanionEnabled()) return
				const target = e.target;
				if (!target || root.contains(target)) return;
				const isChatEl = target.tagName === "TEXTAREA" || target.isContentEditable;
				if (!isChatEl) return;
				const text = (target.tagName === "TEXTAREA" ? target.value : target.textContent) || "";
				const trimmed = text.trim();
				if (trimmed.length < 2) return;
				if (debounceTimer) clearTimeout(debounceTimer);
				debounceTimer = setTimeout(() => {
					if (!root.classList.contains("vkb-hidden")) fetchSuggest(trimmed);
				}, 600);
			};
			document.addEventListener("input", onGlobalInput, true);

			// Auto-hide when disabled by user OR when viewing the Multimedia KB iframe panel itself
			const syncVisibility = () => {
				if (!isCompanionEnabled()) {
					root.classList.add("vkb-hidden");
					return;
				}
				const kbFrame = document.querySelector('iframe[src*="/api/video-kb/panel"]');
				let onKbPage = false;
				if (kbFrame) {
					const r = kbFrame.getBoundingClientRect();
					onKbPage = r.width > 120 && r.height > 120;
				}
				root.classList.toggle("vkb-hidden", onKbPage);
			};
			const onStorage = (ev) => {
				if (ev.key === ENABLED_KEY) syncVisibility();
			};
			window.addEventListener("storage", onStorage);
			const visTimer = setInterval(syncVisibility, 700);
			syncVisibility();
			render();

			return () => {
				clearInterval(visTimer);
				if (debounceTimer) clearTimeout(debounceTimer);
				if (toastTimer) clearTimeout(toastTimer);
				window.removeEventListener("storage", onStorage);
				root.removeEventListener("pointerdown", onPointerDown);
				root.removeEventListener("click", onRootClick);
				root.removeEventListener("keydown", onRootKeydown);
				document.removeEventListener("input", onGlobalInput, true);
				root.remove();
				styleEl.remove();
			};
		}

		function apply(ctx) {
			ctx.slots.inject("main", () => ctx.slots.register({
				name: "main",
				key: "video-kb"
			}, () => (0, react.createElement)("iframe", {
				title: "DSH Media KB · 多媒体知识库与星图",
				src: "/api/video-kb/panel",
				style: {
					width: "100%",
					height: "100%",
					border: 0,
					display: "block"
				},
				referrerPolicy: "no-referrer"
			})));
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist",
				id: "video-kb",
				order: 24,
				label: () => "多媒体知识库"
			}, () => (0, react.createElement)("span", {
				"aria-hidden": true,
				style: {
					fontWeight: 600,
					fontSize: 15
				}
			}, "知")));

			const disposeCompanion = mountKnowledgeCompanion();
			if (typeof ctx.effect === "function") {
				ctx.effect(() => disposeCompanion);
			}
		}
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

/* =========================================================
   Prompt Compactor — Lógica do editor
   ---------------------------------------------------------
   Responsabilidades:
   - Espelhar o conteúdo do editor (esquerda) em uma versão
     processada de linha única (direita).
   - Suportar dois modos: "Compactação simples" e "agressiva".
   - Persistir entrada e modo em localStorage.
   - Atalhos: Ctrl+S (copiar), Tab (inserir tabulação).
   - Painel esquerdo usa CodeMirror 5 (modo markdown) com
     highlight de fences ``` por linguagem.
   ========================================================= */

(() => {
    "use strict";

    // ---------- Constantes ----------
    const STORAGE_KEY_TEXT = "promptCompactor.input";
    const STORAGE_KEY_MODE = "promptCompactor.mode"; // "simple" | "aggressive"
    const STORAGE_KEY_MODEL = "promptCompactor.model"; // id em MODELS
    const FEEDBACK_TIMEOUT = 1600;

    /* ---------------------------------------------------------
       Registry de modelos / tokenizadores
       ---------------------------------------------------------
       Cada modelo expõe um loader assíncrono que devolve uma
       função `(text) => número-de-tokens`. Carregamos sob
       demanda (lazy) para não baixar bibliotecas que o usuário
       não vai usar. A escolha fica persistida em localStorage.
       --------------------------------------------------------- */

    const MODELS = {
        llama3: {
            label: "Llama 3.x",
            accurate: true,
            note:
                "Tokenizador oficial da família Llama 3 — exato para os modelos 3, 3.1, 3.2 e 3.3 (incluindo o 70B-Instruct).",
            loader: async () => {
                const mod = await import(
                    "https://esm.sh/llama3-tokenizer-js@1"
                );
                const t = mod.default;
                return (text) => t.encode(text).length;
            },
        },
        gpt: {
            label: "GPT-4 / 3.5",
            accurate: true,
            note:
                "Encoding cl100k_base — exato para GPT-4, GPT-3.5-turbo e GPT-4-turbo.",
            loader: async () => {
                const mod = await import("https://esm.sh/gpt-tokenizer@2");
                return (text) => mod.encode(text).length;
            },
        },
        gpt4o: {
            label: "GPT-4o",
            accurate: true,
            note:
                "Encoding o200k_base — usado pelo GPT-4o e GPT-4o-mini.",
            loader: async () => {
                const mod = await import(
                    "https://esm.sh/gpt-tokenizer@2/encoding/o200k_base"
                );
                return (text) => mod.encode(text).length;
            },
        },
        estimate: {
            label: "Estimativa",
            accurate: false,
            note:
                "Heurística simples de ~4 caracteres por token. Não baixa nada e pode errar ±20%.",
            loader: async () => (text) => Math.ceil(text.length / 4),
        },
    };

    const FALLBACK_COUNT = (text) => Math.ceil(text.length / 4);

    // ---------- Referências do DOM ----------
    const inputTextarea = document.getElementById("input");
    const output = document.getElementById("output");
    const inputCounter = document.getElementById("inputCounter");
    const outputCounter = document.getElementById("outputCounter");
    const copyBtn = document.getElementById("copyBtn");
    const clearBtn = document.getElementById("clearBtn");
    const copyFeedback = document.getElementById("copyFeedback");
    const modeSimpleBtn = document.getElementById("modeSimple");
    const modeAggressiveBtn = document.getElementById("modeAggressive");
    const expandBtn = document.getElementById("expandBtn");
    const modelSelect = document.getElementById("modelSelect");
    const modelSelectWrap = modelSelect?.closest(".model-select") || null;
    const inputPanel = inputTextarea.closest(".panel");

    // ---------- Estado ----------
    let currentMode = "simple"; // padrão
    let feedbackTimer = null;
    let editor = null; // instância do CodeMirror (preenchida em init)
    let currentModelId = "llama3"; // padrão pro projeto atual do usuário
    let countFn = FALLBACK_COUNT; // troca quando o tokenizer carrega

    /* ---------------------------------------------------------
       Transformações
       ---------------------------------------------------------
       Regras (regra do projeto):
       - Sempre remover quebras de linha (\r, \n) e tabs (\t).
       - Preservar todo o resto: aspas, símbolos, markdown, etc.
       - Modo agressivo: também colapsa múltiplos espaços
         resultantes em um único espaço e remove espaços nas
         bordas. Continua sem alterar caracteres especiais.
       --------------------------------------------------------- */

    /**
     * Compactação simples: remove apenas \r, \n e \t,
     * substituindo cada ocorrência por um único espaço.
     * Nada mais é alterado.
     */
    function compactSimple(text) {
        return text.replace(/[\r\n\t]+/g, " ");
    }

    /**
     * Compactação agressiva: aplica a simples e em seguida
     * colapsa sequências de espaços em um único espaço,
     * removendo também espaços nas bordas.
     */
    function compactAggressive(text) {
        return compactSimple(text)
            .replace(/ {2,}/g, " ")
            .trim();
    }

    function processText(text) {
        if (!text) return "";
        return currentMode === "aggressive"
            ? compactAggressive(text)
            : compactSimple(text);
    }

    /* ---------------------------------------------------------
       Atualização da UI
       --------------------------------------------------------- */

    function getInputValue() {
        return editor ? editor.getValue() : inputTextarea.value;
    }

    function setInputValue(value) {
        if (editor) {
            editor.setValue(value);
        } else {
            inputTextarea.value = value;
        }
    }

    /* ---------------------------------------------------------
       Contagem de tokens
       ---------------------------------------------------------
       Usa o tokenizador do modelo ativo (Llama 3, GPT cl100k,
       GPT-4o o200k ou heurística). Se o módulo falhar, mantém
       o fallback heurístico para não quebrar a UI.
       --------------------------------------------------------- */

    function countTokens(text) {
        if (!text) return 0;
        try {
            return countFn(text);
        } catch (_) {
            return FALLBACK_COUNT(text);
        }
    }

    function formatMetric(chars, tokens) {
        const model = MODELS[currentModelId] || MODELS.estimate;
        const charStr = chars.toLocaleString("pt-BR");
        const tokenStr = tokens.toLocaleString("pt-BR");
        const charLabel = chars === 1 ? "char" : "chars";

        // Quando é aproximado (heurística ou erro de load), prefixa "~"
        const usingFallback = countFn === FALLBACK_COUNT && model.accurate;
        const inaccurate = !model.accurate || usingFallback;
        const prefix = inaccurate ? "~" : "";

        const tokenTitle = usingFallback
            ? `${model.label}: tokenizador ainda carregando — exibindo estimativa.`
            : model.note;

        const cls = inaccurate
            ? "metric metric-tokens is-estimate"
            : "metric metric-tokens";

        return (
            `<span class="metric">${charStr} ${charLabel}</span>` +
            `<span class="metric-sep">·</span>` +
            `<span class="${cls}" title="${tokenTitle}">${prefix}${tokenStr} tokens · ${model.label}</span>`
        );
    }

    function updateCounters(rawText, processedText) {
        inputCounter.innerHTML = formatMetric(
            rawText.length,
            countTokens(rawText)
        );
        outputCounter.innerHTML = formatMetric(
            processedText.length,
            countTokens(processedText)
        );
    }

    function render() {
        const raw = getInputValue();
        const processed = processText(raw);
        output.value = processed;
        updateCounters(raw, processed);
    }

    /* ---------------------------------------------------------
       Persistência (localStorage)
       --------------------------------------------------------- */

    function saveText() {
        try {
            localStorage.setItem(STORAGE_KEY_TEXT, getInputValue());
        } catch (_) {
            /* localStorage indisponível — ignora silenciosamente */
        }
    }

    function saveMode() {
        try {
            localStorage.setItem(STORAGE_KEY_MODE, currentMode);
        } catch (_) {
            /* idem */
        }
    }

    function saveModel() {
        try {
            localStorage.setItem(STORAGE_KEY_MODEL, currentModelId);
        } catch (_) {
            /* idem */
        }
    }

    function restoreState() {
        try {
            const savedText = localStorage.getItem(STORAGE_KEY_TEXT);
            if (typeof savedText === "string") {
                setInputValue(savedText);
            }
            const savedMode = localStorage.getItem(STORAGE_KEY_MODE);
            if (savedMode === "simple" || savedMode === "aggressive") {
                setMode(savedMode, { skipSave: true });
            }
            const savedModel = localStorage.getItem(STORAGE_KEY_MODEL);
            if (savedModel && MODELS[savedModel]) {
                currentModelId = savedModel;
            }
            if (modelSelect) modelSelect.value = currentModelId;
        } catch (_) {
            /* ignora */
        }
    }

    /* ---------------------------------------------------------
       Modo de compactação
       --------------------------------------------------------- */

    function setMode(mode, { skipSave = false } = {}) {
        currentMode = mode;
        const isSimple = mode === "simple";
        modeSimpleBtn.classList.toggle("active", isSimple);
        modeAggressiveBtn.classList.toggle("active", !isSimple);
        modeSimpleBtn.setAttribute("aria-pressed", String(isSimple));
        modeAggressiveBtn.setAttribute("aria-pressed", String(!isSimple));
        if (!skipSave) saveMode();
        render();
    }

    /* ---------------------------------------------------------
       Copiar resultado
       --------------------------------------------------------- */

    function showFeedback(message, isError = false) {
        copyFeedback.textContent = message;
        copyFeedback.classList.toggle("error", isError);
        copyFeedback.classList.add("show");
        clearTimeout(feedbackTimer);
        feedbackTimer = setTimeout(() => {
            copyFeedback.classList.remove("show");
        }, FEEDBACK_TIMEOUT);
    }

    async function copyOutput() {
        const text = output.value;
        if (!text) {
            showFeedback("Nada para copiar", true);
            return;
        }

        try {
            // Caminho moderno
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
            } else {
                // Fallback para file:// ou navegadores antigos
                output.removeAttribute("readonly");
                output.select();
                output.setSelectionRange(0, text.length);
                const ok = document.execCommand("copy");
                output.setAttribute("readonly", "");
                output.blur();
                if (!ok) throw new Error("execCommand falhou");
            }
            showFeedback("Copiado!");
        } catch (err) {
            console.error(err);
            showFeedback("Falha ao copiar", true);
        }
    }

    /* ---------------------------------------------------------
       Limpar campos
       --------------------------------------------------------- */

    function clearAll() {
        setInputValue("");
        output.value = "";
        saveText();
        render();
        if (editor) editor.focus();
        else inputTextarea.focus();
    }

    /* ---------------------------------------------------------
       Fullscreen do painel de entrada
       ---------------------------------------------------------
       Tela cheia para codificar com mais espaço. Esc fecha.
       Após o toggle chamamos editor.refresh() para que o
       CodeMirror recalcule alturas/linhas com a nova viewport.
       --------------------------------------------------------- */

    function isFullscreen() {
        return inputPanel.classList.contains("is-fullscreen");
    }

    function setFullscreen(enabled) {
        inputPanel.classList.toggle("is-fullscreen", enabled);
        document.body.classList.toggle("fullscreen-locked", enabled);
        expandBtn.setAttribute("aria-pressed", String(enabled));

        // Atualiza ícone e rótulo
        const label = expandBtn.querySelector(".expand-label");
        const icon = expandBtn.querySelector(".expand-icon");
        if (label) label.textContent = enabled ? "Recolher" : "Expandir";
        if (icon) icon.textContent = enabled ? "⤺" : "⛶";
        expandBtn.title = enabled
            ? "Recolher editor (Esc)"
            : "Expandir editor em tela cheia (Esc para sair)";

        // Reflow do CodeMirror após mudança de tamanho
        if (editor) {
            // Esperamos o próximo frame para o layout aplicar a classe
            requestAnimationFrame(() => {
                editor.refresh();
                editor.focus();
            });
        }
    }

    function toggleFullscreen() {
        setFullscreen(!isFullscreen());
    }

    /* ---------------------------------------------------------
       Atalhos globais (fora do editor)
       --------------------------------------------------------- */

    function handleGlobalKeydown(e) {
        // Ctrl+S (ou Cmd+S no Mac) → copiar resultado
        const isSave =
            (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s";
        if (isSave) {
            e.preventDefault();
            copyOutput();
            return;
        }

        // Esc → sair do fullscreen, se ativo
        if (e.key === "Escape" && isFullscreen()) {
            e.preventDefault();
            setFullscreen(false);
        }
    }

    /* ---------------------------------------------------------
       Inicialização do CodeMirror
       ---------------------------------------------------------
       Usa o modo "markdown" com highlight de fences ```lang
       (precisa dos modos das linguagens carregados no HTML).
       Comportamentos importantes preservados:
       - Tab insere tabulação (\t) graças a indentWithTabs.
       - Smart indent: ao dar Enter dentro de um fence de
         código, herda a indentação da linha anterior.
       - Ctrl+S dentro do editor também copia o resultado.
       --------------------------------------------------------- */

    function initEditor() {
        if (typeof CodeMirror === "undefined") {
            // CDN falhou: mantém a textarea simples como fallback.
            console.warn(
                "[Prompt Compactor] CodeMirror não carregou; usando textarea padrão."
            );
            inputTextarea.addEventListener("input", () => {
                saveText();
                render();
            });
            // Tab manual no fallback (mantém o comportamento original)
            inputTextarea.addEventListener("keydown", (e) => {
                if (e.key !== "Tab") return;
                e.preventDefault();
                const s = inputTextarea.selectionStart;
                const en = inputTextarea.selectionEnd;
                const v = inputTextarea.value;
                inputTextarea.value = v.slice(0, s) + "\t" + v.slice(en);
                inputTextarea.selectionStart = inputTextarea.selectionEnd =
                    s + 1;
                saveText();
                render();
            });
            return;
        }

        // Modo customizado: markdown com overlay que destaca
        // tags estilo HTML (<task>, </task>, <foo attr="x">,
        // <br/> etc.) garantindo coloração mesmo para tags
        // não-padrão que o markdown não reconhece.
        if (!CodeMirror.modes["markdown-tags"]) {
            const tagOverlay = {
                token: function (stream) {
                    // Tenta casar uma tag completa na posição atual
                    if (
                        stream.match(
                            /<\/?[A-Za-z][\w-]*(?:\s+[^<>]*)?\/?>/
                        )
                    ) {
                        return "promptTag";
                    }
                    // Sem tag: avança até o próximo possível início
                    while (stream.next() != null) {
                        if (stream.peek() === "<") break;
                    }
                    return null;
                },
            };

            CodeMirror.defineMode("markdown-tags", function (config) {
                const base = CodeMirror.getMode(config, {
                    name: "markdown",
                    fencedCodeBlockHighlighting: true,
                    highlightFormatting: true,
                });
                // combine:false → a classe do overlay substitui a
                // do markdown nas posições casadas, garantindo cor
                // consistente em todas as tags.
                return CodeMirror.overlayMode(base, tagOverlay, false);
            });
        }

        editor = CodeMirror.fromTextArea(inputTextarea, {
            mode: "markdown-tags",
            theme: "material-darker",
            lineNumbers: true,
            lineWrapping: true,
            indentUnit: 4,
            tabSize: 4,
            indentWithTabs: true,
            smartIndent: true,
            matchBrackets: true,
            styleActiveLine: true,
            autofocus: true,
            // Ctrl+S e Cmd+S copiam o resultado mesmo com foco no editor.
            // Tab/Shift-Tab usam o comportamento padrão (indentMore/Less),
            // que com indentWithTabs:true insere \t.
            extraKeys: {
                "Ctrl-S": () => copyOutput(),
                "Cmd-S": () => copyOutput(),
            },
        });

        // Atualização em tempo real
        editor.on("change", () => {
            saveText();
            render();
        });
    }

    /* ---------------------------------------------------------
       Bindings de UI (botões, atalhos globais)
       --------------------------------------------------------- */

    function bindEvents() {
        copyBtn.addEventListener("click", copyOutput);
        clearBtn.addEventListener("click", clearAll);
        expandBtn.addEventListener("click", toggleFullscreen);

        modeSimpleBtn.addEventListener("click", () => setMode("simple"));
        modeAggressiveBtn.addEventListener("click", () =>
            setMode("aggressive")
        );

        document.addEventListener("keydown", handleGlobalKeydown);
    }

    /* ---------------------------------------------------------
       Troca de modelo / tokenizador
       ---------------------------------------------------------
       Carrega o tokenizador do modelo escolhido sob demanda.
       Cacheia em MODELS[id]._countFn para evitar re-download
       em trocas subsequentes. Durante o carregamento, marca o
       wrapper como .is-loading para feedback visual e mantém
       o fallback heurístico ativo.
       --------------------------------------------------------- */

    async function setActiveModel(modelId) {
        const model = MODELS[modelId];
        if (!model) return;
        currentModelId = modelId;
        saveModel();

        // Cache hit: troca imediata
        if (model._countFn) {
            countFn = model._countFn;
            render();
            return;
        }

        // Indica carregamento e exibe estimativa enquanto baixa
        countFn = FALLBACK_COUNT;
        modelSelectWrap?.classList.add("is-loading");
        render();

        try {
            const fn = await model.loader();
            model._countFn = fn; // cache
            // Só aplica se o usuário não trocou de modelo no meio do load
            if (currentModelId === modelId) {
                countFn = fn;
            }
        } catch (err) {
            console.warn(
                `[Prompt Compactor] Falha ao carregar tokenizer "${modelId}":`,
                err
            );
            // mantém FALLBACK_COUNT
        } finally {
            modelSelectWrap?.classList.remove("is-loading");
            render();
        }
    }

    function bindModelSelect() {
        if (!modelSelect) return;
        modelSelect.addEventListener("change", (e) => {
            setActiveModel(e.target.value);
        });
    }

    /* ---------------------------------------------------------
       Boot
       --------------------------------------------------------- */

    function init() {
        initEditor();
        restoreState();
        bindEvents();
        bindTokenizer();
        render();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();

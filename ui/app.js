import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import katex from 'katex';

const app = new App({ name: 'Agent Group Chat', version: '0.4.0' }, {});

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const uiState = {
  activeChatType: 'group', // 'group' | 'dm'
  activeChatId: '',
  activeGroupId: '',
  activeDmId: '',
  chatList: [],
  groups: [],
  activeGroup: {
    id: '',
    name: 'Agent 群聊',
    workspaceDir: '',
    unrestrictedMode: false,
    freeMode: false,
    freeModeMaxRounds: 6,
    freeModeStatus: null,
    announcement: '',
    activeSessionId: '',
    sessions: [],
    members: [],
    messages: [],
    files: [],
    pendingAgents: [],
    pendingActivities: [],
    pendingPermissions: [],
  },
  activeDm: null,
  notificationsEnabled: true,
  hasAnyPending: false,
  availableAgents: [],
  agentAvatars: {},
  avatarColors: [
    '#2563EB',
    '#7C3AED',
    '#0891B2',
    '#D97706',
    '#DC2626',
    '#059669',
    '#DB2777',
    '#4F46E5',
    '#0D9488',
    '#EA580C',
  ],
  availableModels: [],
  defaultEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  modelsLoaded: false,
  modelsLoading: false,
  modelsUpdatedAt: 0,
  cardSavedMsg: '',
  cardErrorMsg: '',
  editingAvatar: false,
  avatarSaving: false,
  agentsDir: '',
  defaultWorkspaceDir: '',
  searchQuery: '',
  leftOpen: window.innerWidth > 780,
  rightOpen: window.innerWidth > 620,
  plusMenuOpen: false,
  mentionOpen: false,
  mentionStartIndex: -1,
  mentionQuery: '',
  mentionActiveIdx: 0,
  mentionCandidates: [],
  modal: null, // null | 'invite' | 'add_friend' | 'agent_card' | 'create_group' | 'rename_group' | 'questionnaire' | 'free_mode_config' | 'upload_file' | 'preview_file' | 'edit_announcement' | 'edit_workspace'
  workspaceModalScope: 'group', // 'group' | 'dm'
  renameGroupId: '',
  activeQuestionnaire: null, // { scope, messageId, questionnaireId }
  questionnaireDraft: null, // { messageId, answers: [{ selected: string[], useCustom: boolean, customText: string }] }
  permissionSubmittingIds: {},
  cardAgentName: '',
  previewFile: null,
  previewFileScope: 'group',
  previewFileId: '',
  editingFileSummary: false,
  previewLoading: false,
  previewError: '',
  previewPendingImage: null,
  uploading: false,
  sending: false,
  pendingAttachments: [], // [{ id, fileName, size, isImage, previewDataUrl, contentBase64 }]
  composerError: '',
};

let pollTimer = null;
const imageDataCache = new Map(); // cacheKey -> dataUrl | 'loading' | 'error'

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLatexHtml(rawLatex, displayMode) {
  const expr = String(rawLatex || '').trim();
  if (!expr) return '';
  try {
    const rendered = katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
    });
    if (displayMode) {
      return `<div class="wx-math-block" data-latex="${escapeHtml(expr)}" data-display="1">${rendered}</div>`;
    }
    return `<span class="wx-math-inline" data-latex="${escapeHtml(expr)}" data-display="0">${rendered}</span>`;
  } catch {
    return escapeHtml(displayMode ? `$$${expr}$$` : `$${expr}$`);
  }
}

function formatMessageHtml(text) {
  const raw = String(text || '');
  const tokens = [];
  const pushToken = (html, isBlock = false) => {
    const idx = tokens.length;
    tokens.push({ html, isBlock });
    return `@@TOKEN_${idx}@@`;
  };

  // 1. Protect fenced code blocks first
  let work = raw.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code) =>
    pushToken(`<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`, true),
  );

  // 2. Protect inline code
  work = work.replace(/`([^`\n]+)`/g, (_, code) =>
    pushToken(`<code>${escapeHtml(code)}</code>`, false),
  );

  // 3. Extract display math: $$...$$ and \[...\]
  work = work.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_, expr) =>
    pushToken(renderLatexHtml(expr, true), true),
  );
  work = work.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) =>
    pushToken(renderLatexHtml(expr, true), true),
  );

  // 4. Extract inline math: \(...\) and $...$
  work = work.replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) =>
    pushToken(renderLatexHtml(expr, false), false),
  );
  work = work.replace(
    /(?<!\\)\$(?!\$)(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)(?<!\\)\$(?!\d)/g,
    (_, expr) => pushToken(renderLatexHtml(expr, false), false),
  );

  // 5. Escape remaining prose, unescape literal \$, apply bold formatting
  let formatted = escapeHtml(work)
    .replace(/\\\$/g, '$')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // Trim single blank line directly adjacent to display math / code blocks to avoid extra vertical whitespace in pre-wrap
  formatted = formatted.replace(/\n?(@@TOKEN_(\d+)@@)\n?/g, (full, tok, idxStr) => {
    const item = tokens[Number(idxStr)];
    return item && item.isBlock ? tok : full;
  });

  // 6. Restore all placeholders
  formatted = formatted.replace(/@@TOKEN_(\d+)@@/g, (_, i) => tokens[Number(i)]?.html || '');
  return formatted;
}

function findMathElement(node) {
  if (!node) return null;
  const el = node.nodeType === 1 ? node : node.parentElement;
  return el ? el.closest('.wx-math-inline, .wx-math-block') : null;
}

function extractSelectionTextWithLatex(selection) {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const startMath = findMathElement(range.startContainer);
  const endMath = findMathElement(range.endContainer);

  // Case 1: Selection stays inside a single formula -> copy its exact LaTeX source
  if (startMath && startMath === endMath) {
    const latex = startMath.getAttribute('data-latex') || '';
    const isDisplay = startMath.getAttribute('data-display') === '1';
    return isDisplay ? `$$${latex}$$` : `$${latex}$`;
  }

  // Case 2: Selection spans prose and/or multiple formulas
  const expanded = range.cloneRange();
  if (startMath) {
    try {
      expanded.setStartBefore(startMath);
    } catch {
      // ignore
    }
  }
  if (endMath) {
    try {
      expanded.setEndAfter(endMath);
    } catch {
      // ignore
    }
  }

  const fragment = expanded.cloneContents();
  const mathEls = fragment.querySelectorAll('.wx-math-inline, .wx-math-block');
  if (mathEls.length === 0) return null;

  mathEls.forEach((el) => {
    const latex = el.getAttribute('data-latex') || '';
    const isDisplay = el.getAttribute('data-display') === '1';
    const text = isDisplay ? `\n$$${latex}$$\n` : `$${latex}$`;
    el.replaceWith(document.createTextNode(text));
  });

  const container = document.createElement('div');
  container.appendChild(fragment);
  return container.textContent.replace(/\n{3,}/g, '\n\n');
}

document.addEventListener('copy', (e) => {
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') return;
  const sel = window.getSelection();
  const latexText = extractSelectionTextWithLatex(sel);
  if (latexText !== null && e.clipboardData) {
    e.clipboardData.setData('text/plain', latexText);
    e.preventDefault();
  }
});

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileBadge(fileName) {
  const ext = (String(fileName || '').split('.').pop() || '').toLowerCase();
  if (ext === 'md' || ext === 'markdown') return { label: 'MD', cls: 'md' };
  if (ext === 'pdf') return { label: 'PDF', cls: 'pdf' };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) {
    return { label: 'IMG', cls: 'img' };
  }
  return { label: (ext || 'FILE').slice(0, 4).toUpperCase(), cls: '' };
}

function formatChatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hh}:${mm}`;
  }
  const diffDays = Math.floor((now - d) / (24 * 3600 * 1000));
  if (diffDays >= 0 && diffDays < 7) {
    return `${WEEKDAYS[d.getDay()]} ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function formatListTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hh}:${mm}`;
  }
  const diffDays = Math.floor((now - d) / (24 * 3600 * 1000));
  if (diffDays >= 0 && diffDays < 7) {
    return WEEKDAYS[d.getDay()];
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}/${da}`;
}

function getCurrentMessages() {
  if (uiState.activeChatType === 'dm') {
    return uiState.activeDm?.activeSession?.messages || [];
  }
  return uiState.activeGroup.messages || [];
}

function getActiveViewKey() {
  if (uiState.activeChatType === 'dm') {
    return `dm:${uiState.activeDmId}:${uiState.activeDm?.activeSessionId || ''}`;
  }
  return `group:${uiState.activeGroupId}:${uiState.activeGroup.activeSessionId || ''}`;
}

function updateState(next) {
  if (!next || typeof next !== 'object') return;
  const prevViewKey = getActiveViewKey();
  const prevMsgCount = getCurrentMessages().length;

  if (next.activeChatType === 'dm' || next.activeChatType === 'group') {
    uiState.activeChatType = next.activeChatType;
  }
  if (next.activeChatId) uiState.activeChatId = next.activeChatId;
  if (next.activeGroupId) uiState.activeGroupId = next.activeGroupId;
  if ('activeDmId' in next) uiState.activeDmId = next.activeDmId || '';
  if (Array.isArray(next.groups)) uiState.groups = next.groups;
  if (Array.isArray(next.chatList)) {
    uiState.chatList = next.chatList;
  } else if (Array.isArray(next.groups)) {
    uiState.chatList = next.groups.map((g) => ({ type: 'group', ...g }));
  }

  if (next.activeGroup && typeof next.activeGroup === 'object') {
    uiState.activeGroup = {
      id: next.activeGroup.id || uiState.activeGroupId,
      name: next.activeGroup.name || 'Agent 群聊',
      workspaceDir: typeof next.activeGroup.workspaceDir === 'string' ? next.activeGroup.workspaceDir : '',
      unrestrictedMode: Boolean(next.activeGroup.unrestrictedMode),
      freeMode: Boolean(next.activeGroup.freeMode),
      freeModeMaxRounds: Number(next.activeGroup.freeModeMaxRounds) || 6,
      freeModeStatus: next.activeGroup.freeModeStatus || null,
      announcement: typeof next.activeGroup.announcement === 'string' ? next.activeGroup.announcement : '',
      activeSessionId: next.activeGroup.activeSessionId || '',
      sessions: Array.isArray(next.activeGroup.sessions) ? next.activeGroup.sessions : [],
      members: Array.isArray(next.activeGroup.members) ? next.activeGroup.members : [],
      messages: Array.isArray(next.activeGroup.messages) ? next.activeGroup.messages : [],
      files: Array.isArray(next.activeGroup.files) ? next.activeGroup.files : [],
      pendingAgents: Array.isArray(next.activeGroup.pendingAgents)
        ? next.activeGroup.pendingAgents
        : [],
      pendingActivities: Array.isArray(next.activeGroup.pendingActivities)
        ? next.activeGroup.pendingActivities
        : [],
      pendingPermissions: Array.isArray(next.activeGroup.pendingPermissions)
        ? next.activeGroup.pendingPermissions
        : [],
    };
  }

  if ('activeDm' in next) {
    uiState.activeDm = next.activeDm || null;
  }
  if (typeof next.notificationsEnabled === 'boolean') {
    uiState.notificationsEnabled = next.notificationsEnabled;
  }

  uiState.hasAnyPending = Boolean(
    next.hasAnyPending ||
      uiState.activeGroup.pendingAgents.length > 0 ||
      uiState.activeGroup.pendingPermissions.length > 0 ||
      uiState.activeGroup.freeModeStatus?.phase === 'bidding' ||
      uiState.activeDm?.activeSession?.isPending ||
      (uiState.activeDm?.activeSession?.pendingPermissions || []).length > 0,
  );
  if (Array.isArray(next.availableAgents)) uiState.availableAgents = next.availableAgents;
  if (Array.isArray(next.availableModels)) {
    uiState.availableModels = next.availableModels;
    uiState.modelsLoaded = true;
  }
  if (typeof next.modelsUpdatedAt === 'number') {
    uiState.modelsUpdatedAt = next.modelsUpdatedAt;
  }
  if (next.agentAvatars && typeof next.agentAvatars === 'object') {
    uiState.agentAvatars = next.agentAvatars;
  }
  if (Array.isArray(next.avatarColors) && next.avatarColors.length > 0) {
    uiState.avatarColors = next.avatarColors;
  }
  if (next.agentsDir) uiState.agentsDir = next.agentsDir;
  if (next.defaultWorkspaceDir) uiState.defaultWorkspaceDir = next.defaultWorkspaceDir;

  render();

  const nextViewKey = getActiveViewKey();
  const nextMsgCount = getCurrentMessages().length;
  if (nextViewKey !== prevViewKey) {
    closeMentionPopup();
    closeAvatarContextMenu();
    uiState.pendingAttachments = [];
    renderComposerAttachments();
    setComposerError('');
    syncSendButtonState();
  }
  if (nextViewKey !== prevViewKey || nextMsgCount > prevMsgCount) {
    scrollToBottom();
  }

  ensurePolling();
}

function ensurePolling() {
  if (uiState.hasAnyPending) {
    if (!pollTimer) {
      pollTimer = setInterval(async () => {
        try {
          const res = await app.callServerTool({ name: 'gc_get_state', arguments: {} });
          if (res?.structuredContent) {
            updateState(res.structuredContent);
          }
        } catch {
          // ignore transient poll errors
        }
      }, 650);
    }
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function refreshState() {
  try {
    const res = await app.callServerTool({ name: 'gc_get_state', arguments: {} });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function createGroup(name, workspaceDir = '') {
  const res = await app.callServerTool({
    name: 'gc_create_group',
    arguments: { name: name || '', workspaceDir: workspaceDir || '' },
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '创建群聊失败');
  }
  if (res?.structuredContent) {
    uiState.modal = null;
    updateState(res.structuredContent);
    if (window.innerWidth <= 780) {
      uiState.leftOpen = false;
      renderLeftPane();
    }
  }
}

async function renameGroup(groupId, name) {
  const res = await app.callServerTool({
    name: 'gc_rename_group',
    arguments: { groupId: groupId || uiState.activeGroupId, name },
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '修改群名称失败');
  }
  if (res?.structuredContent) {
    uiState.modal = null;
    uiState.renameGroupId = '';
    updateState(res.structuredContent);
  }
}

function openRenameGroupModal(groupId = uiState.activeGroupId) {
  const targetId = groupId || uiState.activeGroupId;
  if (!targetId) return;
  uiState.renameGroupId = targetId;
  uiState.modal = 'rename_group';
  renderModal();
}

function findQuestionnaireByRef(ref) {
  if (!ref || !ref.messageId) return null;
  const msgs =
    ref.scope === 'dm'
      ? uiState.activeDm?.activeSession?.messages || []
      : uiState.activeGroup?.messages || [];
  const msg = msgs.find(
    (m) =>
      m.id === ref.messageId &&
      m.questionnaire &&
      (!ref.questionnaireId || m.questionnaire.id === ref.questionnaireId),
  );
  return msg?.questionnaire || null;
}

function openQuestionnaireModal(scope, messageId, questionnaireId) {
  const ref = { scope, messageId, questionnaireId };
  const q = findQuestionnaireByRef(ref);
  if (!q) return;
  uiState.activeQuestionnaire = ref;
  uiState.questionnaireDraft = {
    messageId,
    answers: (q.questions || []).map(() => ({
      selected: [],
      useCustom: false,
      customText: '',
    })),
  };
  uiState.modal = 'questionnaire';
  renderModal();
}

async function submitQuestionnaire({ scope, messageId, questionnaireId, answers, skipped = false }) {
  const args =
    scope === 'dm'
      ? {
          scope: 'dm',
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          messageId,
          questionnaireId,
          answers,
          skipped,
        }
      : {
          scope: 'group',
          groupId: uiState.activeGroupId,
          sessionId: uiState.activeGroup?.activeSessionId || '',
          messageId,
          questionnaireId,
          answers,
          skipped,
        };
  const res = await app.callServerTool({
    name: 'gc_submit_questionnaire',
    arguments: args,
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '提交问卷失败');
  }
  uiState.modal = null;
  uiState.activeQuestionnaire = null;
  uiState.questionnaireDraft = null;
  if (res?.structuredContent) {
    updateState(res.structuredContent);
    scrollToBottom();
  }
}

async function respondPermission(permId, optionId) {
  if (!permId || !optionId) return;
  uiState.permissionSubmittingIds[permId] = true;
  renderPermissionBar();
  try {
    const res = await app.callServerTool({
      name: 'gc_respond_permission',
      arguments: { permId, optionId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    setComposerError(`权限响应失败：${err?.message || '未知错误'}`);
  } finally {
    delete uiState.permissionSubmittingIds[permId];
    renderPermissionBar();
  }
}

async function setUnrestrictedMode(scope, enabled) {
  try {
    const args =
      scope === 'dm'
        ? { scope: 'dm', dmId: uiState.activeDmId, enabled: Boolean(enabled) }
        : { scope: 'group', groupId: uiState.activeGroupId, enabled: Boolean(enabled) };
    const res = await app.callServerTool({
      name: 'gc_set_unrestricted_mode',
      arguments: args,
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    setComposerError(`切换无限制模式失败：${err?.message || '未知错误'}`);
  }
}

async function setNotificationsEnabled(enabled) {
  try {
    const res = await app.callServerTool({
      name: 'gc_set_notifications_enabled',
      arguments: { enabled: Boolean(enabled) },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    setComposerError(`切换桌面通知失败：${err?.message || '未知错误'}`);
  }
}

async function setFreeMode(enabled) {
  try {
    const res = await app.callServerTool({
      name: 'gc_set_free_mode',
      arguments: { groupId: uiState.activeGroupId, enabled: Boolean(enabled) },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    setComposerError(`切换自由讨论模式失败：${err?.message || '未知错误'}`);
  }
}

async function controlFreeMode(action) {
  try {
    const res = await app.callServerTool({
      name: 'gc_free_mode_control',
      arguments: {
        groupId: uiState.activeGroupId,
        sessionId: uiState.activeGroup?.activeSessionId || '',
        action,
      },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    setComposerError(`操作自由接力失败：${err?.message || '未知错误'}`);
  }
}

async function saveFreeModeConfig(maxRounds) {
  const res = await app.callServerTool({
    name: 'gc_update_free_mode_config',
    arguments: {
      groupId: uiState.activeGroupId,
      maxRounds,
    },
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '保存配置失败');
  }
  if (res?.structuredContent) {
    uiState.modal = null;
    updateState(res.structuredContent);
  }
}

async function saveWorkspace(scope, workspaceDir) {
  const args =
    scope === 'dm'
      ? {
          scope: 'dm',
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          workspaceDir: workspaceDir || '',
        }
      : {
          scope: 'group',
          groupId: uiState.activeGroupId,
          workspaceDir: workspaceDir || '',
        };
  const res = await app.callServerTool({
    name: 'gc_update_workspace',
    arguments: args,
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '保存工作区失败');
  }
  if (res?.structuredContent) {
    uiState.modal = null;
    updateState(res.structuredContent);
  }
}

async function pickFolder(initialDir = '') {
  const res = await app.callServerTool({
    name: 'gc_pick_folder',
    arguments: { initialDir: initialDir || '' },
  });
  return res?.structuredContent || { canceled: true, path: '' };
}

async function revealFile(scope, fileId = '', openFolderOnly = false) {
  try {
    const args =
      scope === 'dm'
        ? {
            scope: 'dm',
            dmId: uiState.activeDmId,
            sessionId: uiState.activeDm?.activeSessionId || '',
            fileId,
            openFolderOnly,
          }
        : {
            scope: 'group',
            groupId: uiState.activeGroupId,
            fileId,
            openFolderOnly,
          };
    await app.callServerTool({
      name: 'gc_reveal_file',
      arguments: args,
    });
  } catch {
    // ignore
  }
}

async function selectGroup(groupId) {
  try {
    const res = await app.callServerTool({
      name: 'gc_select_group',
      arguments: { groupId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
      if (window.innerWidth <= 780) {
        uiState.leftOpen = false;
        renderLeftPane();
      }
    }
  } catch {
    // ignore
  }
}

async function deleteGroup(groupId) {
  try {
    const res = await app.callServerTool({
      name: 'gc_delete_group',
      arguments: { groupId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function createGroupSession() {
  if (!uiState.activeGroupId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_group_create_session',
      arguments: { groupId: uiState.activeGroupId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function selectGroupSession(sessionId) {
  if (!uiState.activeGroupId || !sessionId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_group_select_session',
      arguments: { groupId: uiState.activeGroupId, sessionId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function deleteGroupSession(sessionId) {
  if (!uiState.activeGroupId || !sessionId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_group_delete_session',
      arguments: { groupId: uiState.activeGroupId, sessionId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function inviteAgent(agentName) {
  try {
    const res = await app.callServerTool({
      name: 'gc_invite_agent',
      arguments: { agentName, groupId: uiState.activeGroupId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function removeAgent(agentName) {
  try {
    const res = await app.callServerTool({
      name: 'gc_remove_agent',
      arguments: { agentName, groupId: uiState.activeGroupId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function uploadGroupFile(file, summary) {
  if (!file) return;
  uiState.uploading = true;
  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });

    const res = await app.callServerTool({
      name: 'gc_upload_file',
      arguments: {
        groupId: uiState.activeGroupId,
        fileName: file.name,
        summary: summary || '',
        contentBase64: base64,
      },
    });
    if (res?.structuredContent) {
      uiState.modal = null;
      updateState(res.structuredContent);
      scrollToBottom();
    }
  } finally {
    uiState.uploading = false;
  }
}

async function openFilePreview(fileId) {
  uiState.modal = 'preview_file';
  uiState.previewFile = null;
  uiState.previewFileScope = 'group';
  uiState.previewFileId = fileId;
  uiState.editingFileSummary = false;
  uiState.previewLoading = true;
  uiState.previewError = '';
  renderModal();

  try {
    const res = await app.callServerTool({
      name: 'gc_read_file',
      arguments: { groupId: uiState.activeGroupId, fileId },
    });
    if (res?.structuredContent?.file) {
      uiState.previewFile = res.structuredContent.file;
    } else {
      uiState.previewError = '无法读取该文件内容。';
    }
  } catch (err) {
    uiState.previewError = err?.message || '读取文件失败。';
  } finally {
    uiState.previewLoading = false;
    renderModal();
  }
}

async function saveFileSummary(scope, fileId, summary) {
  const args =
    scope === 'dm'
      ? {
          scope: 'dm',
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          fileId,
          summary,
        }
      : {
          scope: 'group',
          groupId: uiState.activeGroupId,
          fileId,
          summary,
        };
  const res = await app.callServerTool({
    name: 'gc_update_file_summary',
    arguments: args,
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '保存概要失败');
  }
  if (uiState.previewFile && uiState.previewFile.id === fileId) {
    uiState.previewFile = {
      ...uiState.previewFile,
      summary: res?.structuredContent?.updatedSummary ?? summary.trim(),
    };
  }
  uiState.editingFileSummary = false;
  if (res?.structuredContent) {
    updateState(res.structuredContent);
  } else {
    renderModal();
  }
}

async function deleteGroupFile(fileId) {
  try {
    const res = await app.callServerTool({
      name: 'gc_delete_file',
      arguments: { groupId: uiState.activeGroupId, fileId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function saveAnnouncement(announcement) {
  const res = await app.callServerTool({
    name: 'gc_update_announcement',
    arguments: { groupId: uiState.activeGroupId, announcement },
  });
  if (res?.structuredContent) {
    uiState.modal = null;
    updateState(res.structuredContent);
  }
}

async function setMemberAdmin(agentName, isAdmin) {
  try {
    const res = await app.callServerTool({
      name: 'gc_set_member_admin',
      arguments: { groupId: uiState.activeGroupId, agentName, isAdmin },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function addFriend(agentName) {
  try {
    const res = await app.callServerTool({
      name: 'gc_add_friend',
      arguments: { agentName },
    });
    if (res?.structuredContent) {
      uiState.modal = null;
      updateState(res.structuredContent);
      if (window.innerWidth <= 780) {
        uiState.leftOpen = false;
        renderLeftPane();
      }
    }
  } catch {
    // ignore
  }
}

async function openDmFromGroup(groupId, agentName) {
  try {
    const res = await app.callServerTool({
      name: 'gc_open_dm_from_group',
      arguments: { groupId, agentName },
    });
    if (res?.structuredContent) {
      uiState.modal = null;
      updateState(res.structuredContent);
      if (window.innerWidth <= 780) {
        uiState.leftOpen = false;
        renderLeftPane();
      }
    }
  } catch {
    // ignore
  }
}

async function selectDm(dmId) {
  try {
    const res = await app.callServerTool({
      name: 'gc_select_dm',
      arguments: { dmId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
      if (window.innerWidth <= 780) {
        uiState.leftOpen = false;
        renderLeftPane();
      }
    }
  } catch {
    // ignore
  }
}

async function deleteDm(dmId) {
  try {
    const res = await app.callServerTool({
      name: 'gc_delete_dm',
      arguments: { dmId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function createDmSession() {
  if (!uiState.activeDmId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_dm_create_session',
      arguments: { dmId: uiState.activeDmId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function selectDmSession(sessionId) {
  if (!uiState.activeDmId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_dm_select_session',
      arguments: { dmId: uiState.activeDmId, sessionId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function deleteDmSession(sessionId) {
  if (!uiState.activeDmId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_dm_delete_session',
      arguments: { dmId: uiState.activeDmId, sessionId },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function deleteDmFile(fileId) {
  if (!uiState.activeDmId || !uiState.activeDm?.activeSessionId || !fileId) return;
  try {
    const res = await app.callServerTool({
      name: 'gc_dm_delete_file',
      arguments: {
        dmId: uiState.activeDmId,
        sessionId: uiState.activeDm.activeSessionId,
        fileId,
      },
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch {
    // ignore
  }
}

async function openDmFilePreview(fileId) {
  if (!uiState.activeDmId || !uiState.activeDm?.activeSessionId) return;
  uiState.modal = 'preview_file';
  uiState.previewFile = null;
  uiState.previewFileScope = 'dm';
  uiState.previewFileId = fileId;
  uiState.editingFileSummary = false;
  uiState.previewLoading = true;
  uiState.previewError = '';
  renderModal();

  try {
    const res = await app.callServerTool({
      name: 'gc_dm_read_file',
      arguments: {
        dmId: uiState.activeDmId,
        sessionId: uiState.activeDm.activeSessionId,
        fileId,
      },
    });
    if (res?.structuredContent?.file) {
      uiState.previewFile = res.structuredContent.file;
    } else {
      uiState.previewError = '无法读取该文件内容。';
    }
  } catch (err) {
    uiState.previewError = err?.message || '读取文件失败。';
  } finally {
    uiState.previewLoading = false;
    renderModal();
  }
}

function toFileUri(filePath) {
  if (!filePath) return '';
  const normalized = String(filePath).replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

async function openAgentConfigFile(agentName, _filePath) {
  await app.callServerTool({
    name: 'gc_open_agent_file',
    arguments: { agentName },
  });
}

const EFFORT_LABELS = {
  '': '默认（跟随模型）',
  off: 'Off（关闭思考）',
  none: 'None（关闭思考）',
  low: 'Low（低）',
  medium: 'Medium（中）',
  high: 'High（高）',
  xhigh: 'XHigh（极高）',
  max: 'Max（最高）',
  ultra: 'Ultra（超深度）',
};

function formatModelsUpdatedAt(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '';
  }
}

async function refreshModelsList() {
  if (uiState.modelsLoading) return;
  uiState.modelsLoading = true;
  uiState.cardErrorMsg = '';
  uiState.cardSavedMsg = '正在拉取最新模型列表…';
  if (uiState.modal === 'agent_card') renderModal();
  try {
    const res = await app.callServerTool({
      name: 'gc_list_models',
      arguments: { forceRefresh: true },
    });
    const sc = res?.structuredContent;
    if (Array.isArray(sc?.models)) {
      uiState.availableModels = sc.models;
      uiState.modelsLoaded = true;
    }
    if (Array.isArray(sc?.defaultEfforts)) {
      uiState.defaultEfforts = sc.defaultEfforts;
    }
    if (typeof sc?.updatedAt === 'number') {
      uiState.modelsUpdatedAt = sc.updatedAt;
    }
    if (sc?.refreshFailed) {
      uiState.cardSavedMsg = '';
      uiState.cardErrorMsg = `刷新模型列表失败（已保留上次缓存）：${sc.error || '未知错误'}`;
    } else {
      uiState.cardErrorMsg = '';
      uiState.cardSavedMsg = `已刷新模型列表（共 ${uiState.availableModels.length} 个）`;
    }
  } catch (err) {
    uiState.cardSavedMsg = '';
    uiState.cardErrorMsg = `刷新模型列表失败（已保留上次缓存）：${err?.message || '未知错误'}`;
  } finally {
    uiState.modelsLoading = false;
    if (uiState.modal === 'agent_card') renderModal();
  }
}

async function saveAgentModelConfig(scope, agentName, model, effort) {
  const args =
    scope === 'dm'
      ? {
          scope: 'dm',
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          model: model || '',
          effort: effort || '',
        }
      : {
          scope: 'group',
          groupId: uiState.activeGroupId,
          agentName,
          model: model || '',
          effort: effort || '',
        };
  const res = await app.callServerTool({
    name: 'gc_set_agent_model',
    arguments: args,
  });
  if (res?.isError) {
    throw new Error(res.content?.[0]?.text || '保存模型设置失败');
  }
  uiState.cardSavedMsg = '已保存，下条回复生效';
  if (res?.structuredContent) {
    updateState(res.structuredContent);
  }
  renderModal();
}

function resolveContactAvatar(agentName, fallbackText = 'AI', fallbackColor = '#2563EB') {
  const custom = agentName ? uiState.agentAvatars?.[agentName] : null;
  const rawImg = custom?.avatarImageUrl || '';
  const safeImg = /^data:image\/(png|jpeg|webp|gif|bmp);base64,/i.test(rawImg) ? rawImg : '';
  return {
    avatarText: custom?.avatarText || fallbackText || 'AI',
    avatarColor: custom?.avatarColor || fallbackColor || '#2563EB',
    avatarImageUrl: safeImg,
  };
}

function renderAvatarContent(info) {
  if (info?.avatarImageUrl) {
    return `<img class="wx-avatar-img" src="${escapeHtml(info.avatarImageUrl)}" alt="" />`;
  }
  return escapeHtml(info?.avatarText || 'AI');
}

async function cropImageToAvatar(file) {
  if (!file) throw new Error('未选择图片文件');
  const mime = String(file.type || '').toLowerCase();
  const isGif = mime === 'image/gif' || /\.gif$/i.test(file.name || '');

  // Keep animated GIF untouched if compact enough
  if (isGif && file.size <= 512 * 1024) {
    const dataUrl = await readFileAsDataUrl(file);
    const comma = dataUrl.indexOf(',');
    return {
      imageBase64: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
      imageExt: '.gif',
    };
  }

  const dataUrl = await readFileAsDataUrl(file);
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('无法解析该图片文件'));
    el.src = dataUrl;
  });

  const size = 160;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('当前环境不支持图片裁剪');
  }
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const side = Math.min(srcW, srcH);
  const sx = Math.max(0, (srcW - side) / 2);
  const sy = Math.max(0, (srcH - side) / 2);
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);

  let outUrl = canvas.toDataURL('image/webp', 0.86);
  let ext = '.webp';
  if (!outUrl.startsWith('data:image/webp')) {
    outUrl = canvas.toDataURL('image/png');
    ext = '.png';
  }
  const comma = outUrl.indexOf(',');
  return {
    imageBase64: comma >= 0 ? outUrl.slice(comma + 1) : outUrl,
    imageExt: ext,
  };
}

async function saveAgentAvatar(agentName, payload = {}) {
  uiState.avatarSaving = true;
  if (uiState.modal === 'agent_card') renderModal();
  try {
    const res = await app.callServerTool({
      name: 'gc_set_agent_avatar',
      arguments: { agentName, ...payload },
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || '保存头像失败');
    }
    uiState.cardSavedMsg = payload.reset ? '已恢复默认头像' : '头像已更新';
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } finally {
    uiState.avatarSaving = false;
    if (uiState.modal === 'agent_card') renderModal();
  }
}

function openAgentCard(agentName) {
  uiState.cardAgentName = agentName;
  uiState.cardSavedMsg = '';
  uiState.cardErrorMsg = '';
  uiState.editingAvatar = false;
  uiState.avatarSaving = false;
  uiState.modal = 'agent_card';
  renderModal();
}

function isImageFileName(fileName) {
  const ext = (String(fileName || '').split('.').pop() || '').toLowerCase();
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`读取文件 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

function setComposerError(msg) {
  uiState.composerError = msg || '';
  const errEl = document.getElementById('wx-composer-error');
  if (errEl) errEl.textContent = uiState.composerError;
}

function openPendingImagePreview(item) {
  if (!item?.isImage || !item.previewDataUrl) return;
  uiState.previewPendingImage = item;
  uiState.modal = 'preview_pending_image';
  renderModal();
}

function renderComposerAttachments() {
  const tray = document.getElementById('wx-composer-attachments');
  if (!tray) return;
  const items = uiState.pendingAttachments || [];
  tray.classList.toggle('has-items', items.length > 0);
  tray.innerHTML = '';

  for (const item of items) {
    if (item.isImage && item.previewDataUrl) {
      const chip = document.createElement('div');
      chip.className = 'wx-pending-img-chip';
      chip.title = `${item.fileName} (${formatBytes(item.size)}) · 点击预览`;
      chip.innerHTML = `
        <img src="${item.previewDataUrl}" alt="${escapeHtml(item.fileName)}" />
        <button class="wx-pending-remove" type="button" title="移除">&times;</button>
      `;
      chip.addEventListener('click', () => {
        openPendingImagePreview(item);
      });
      chip.querySelector('.wx-pending-remove').addEventListener('click', (e) => {
        e.stopPropagation();
        uiState.pendingAttachments = uiState.pendingAttachments.filter((a) => a.id !== item.id);
        renderComposerAttachments();
        syncSendButtonState();
      });
      tray.appendChild(chip);
    } else {
      const badge = getFileBadge(item.fileName);
      const chip = document.createElement('div');
      chip.className = 'wx-pending-file-chip';
      chip.title = `${item.fileName} (${formatBytes(item.size)})`;
      chip.innerHTML = `
        <div class="wx-file-mini-badge ${badge.cls}">${escapeHtml(badge.label)}</div>
        <div class="wx-pending-file-info">
          <div class="wx-pending-file-name">${escapeHtml(item.fileName)}</div>
          <div class="wx-pending-file-size">${escapeHtml(formatBytes(item.size))}</div>
        </div>
        <button class="wx-pending-remove" type="button" title="移除">&times;</button>
      `;
      chip.querySelector('.wx-pending-remove').addEventListener('click', () => {
        uiState.pendingAttachments = uiState.pendingAttachments.filter((a) => a.id !== item.id);
        renderComposerAttachments();
        syncSendButtonState();
      });
      tray.appendChild(chip);
    }
  }
}

async function addFilesToComposer(fileList, { pasted = false } = {}) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  setComposerError('');

  const MAX_BATCH_FILES = 6;
  const errors = [];

  for (const file of files) {
    if (uiState.pendingAttachments.length >= MAX_BATCH_FILES) {
      errors.push(`单次最多发送 ${MAX_BATCH_FILES} 个文件/图片`);
      break;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      errors.push(`${file.name || '文件'} 超过 5 MB 上限`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const comma = dataUrl.indexOf(',');
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      let fileName = (file.name || '').trim();
      const mimeImage = String(file.type || '').startsWith('image/');
      if (!fileName || (pasted && /^image\.\w+$/i.test(fileName))) {
        const extFromMime = (String(file.type || '').split('/')[1] || 'png')
          .replace('jpeg', 'jpg')
          .replace(/[^a-z0-9]/gi, '') || 'png';
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${Math.random().toString(36).slice(2, 5)}`;
        fileName = `image_${stamp}.${extFromMime}`;
      }
      const isImg = mimeImage || isImageFileName(fileName);
      uiState.pendingAttachments.push({
        id: `pa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        fileName,
        size: file.size,
        isImage: isImg,
        previewDataUrl: isImg ? dataUrl : '',
        contentBase64: base64,
      });
    } catch (err) {
      errors.push(err?.message || '读取文件失败');
    }
  }

  if (errors.length > 0) {
    setComposerError(errors[0]);
  }
  renderComposerAttachments();
  syncSendButtonState();
  const input = document.getElementById('composer-input');
  if (input) input.focus();
}

async function sendMessage() {
  const input = document.getElementById('composer-input');
  if (!input) return;
  const text = input.value.trim();
  const staged = [...(uiState.pendingAttachments || [])];
  if ((!text && staged.length === 0) || uiState.sending) return;

  uiState.sending = true;
  setComposerError('');
  closeMentionPopup();
  input.value = '';
  uiState.pendingAttachments = [];
  renderComposerAttachments();
  syncSendButtonState();

  const filesPayload = staged.map((item) => ({
    fileName: item.fileName,
    contentBase64: item.contentBase64,
  }));

  try {
    let res;
    if (uiState.activeChatType === 'dm' && uiState.activeDmId) {
      res = await app.callServerTool({
        name: 'gc_dm_send_message',
        arguments: {
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          text,
          files: filesPayload,
        },
      });
    } else {
      res = await app.callServerTool({
        name: 'gc_send_message',
        arguments: {
          text,
          groupId: uiState.activeGroupId,
          sessionId: uiState.activeGroup.activeSessionId || '',
          files: filesPayload,
        },
      });
    }
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || '发送失败');
    }
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
  } catch (err) {
    // Restore unsent draft on error
    if (text && !input.value) input.value = text;
    if (staged.length > 0) {
      uiState.pendingAttachments = [...staged, ...uiState.pendingAttachments];
      renderComposerAttachments();
    }
    setComposerError(err?.message || '发送失败，请重试');
  } finally {
    uiState.sending = false;
    syncSendButtonState();
    scrollToBottom();
  }
}

function closeMentionPopup() {
  if (!uiState.mentionOpen) return;
  uiState.mentionOpen = false;
  uiState.mentionStartIndex = -1;
  uiState.mentionQuery = '';
  uiState.mentionActiveIdx = 0;
  uiState.mentionCandidates = [];
  renderMentionPopup();
}

function updateMentionStateFromInput() {
  const input = document.getElementById('composer-input');
  if (!input || uiState.activeChatType !== 'group') {
    closeMentionPopup();
    return;
  }
  const members = uiState.activeGroup.members || [];
  if (members.length === 0) {
    closeMentionPopup();
    return;
  }

  const cursor = input.selectionStart ?? input.value.length;
  const beforeCursor = input.value.slice(0, cursor);
  const match = beforeCursor.match(/(?:^|[^A-Za-z0-9_.-])@([^\s@]*)$/);
  if (!match) {
    closeMentionPopup();
    return;
  }

  const query = (match[1] || '').toLowerCase();
  const atIndex = cursor - (match[1] || '').length - 1;
  const filtered = members.filter((m) => {
    if (!query) return true;
    return (
      (m.name || '').toLowerCase().includes(query) ||
      (m.description || '').toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    closeMentionPopup();
    return;
  }

  const queryChanged = query !== uiState.mentionQuery || atIndex !== uiState.mentionStartIndex;
  uiState.mentionOpen = true;
  uiState.mentionStartIndex = atIndex;
  uiState.mentionQuery = query;
  uiState.mentionCandidates = filtered;
  if (queryChanged || uiState.mentionActiveIdx >= filtered.length) {
    uiState.mentionActiveIdx = 0;
  }
  renderMentionPopup();
}

function selectMentionCandidate(memberName) {
  const input = document.getElementById('composer-input');
  if (!input || !memberName) return;
  const start = uiState.mentionStartIndex;
  const cursor = input.selectionStart ?? input.value.length;
  if (start >= 0 && start <= cursor) {
    const inserted = `@${memberName} `;
    const before = input.value.slice(0, start);
    const after = input.value.slice(cursor);
    input.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    input.focus();
    input.setSelectionRange(nextPos, nextPos);
  }
  closeMentionPopup();
  syncSendButtonState();
}

function renderMentionPopup() {
  const popup = document.getElementById('wx-mention-popup');
  if (!popup) return;
  if (
    !uiState.mentionOpen ||
    uiState.activeChatType !== 'group' ||
    uiState.mentionCandidates.length === 0
  ) {
    popup.classList.remove('open');
    popup.innerHTML = '';
    return;
  }

  popup.classList.add('open');
  popup.innerHTML = '';
  uiState.mentionCandidates.forEach((member, idx) => {
    const av = resolveContactAvatar(member.name, member.avatarText, member.avatarColor);
    const item = document.createElement('div');
    item.className = `wx-mention-item${idx === uiState.mentionActiveIdx ? ' active' : ''}`;
    item.innerHTML = `
      <div class="wx-mention-avatar" style="background:${escapeHtml(av.avatarColor)}">${renderAvatarContent(av)}</div>
      <div class="wx-mention-name">${escapeHtml(member.name)}</div>
      ${member.isAdmin ? '<span class="wx-admin-tag">管理员</span>' : ''}
    `;
    item.addEventListener('mouseenter', () => {
      if (uiState.mentionActiveIdx !== idx) {
        uiState.mentionActiveIdx = idx;
        popup.querySelectorAll('.wx-mention-item').forEach((el, i) => {
          el.classList.toggle('active', i === idx);
        });
      }
    });
    item.addEventListener('mousedown', (e) => {
      e.preventDefault();
      selectMentionCandidate(member.name);
    });
    popup.appendChild(item);
  });

  const activeEl = popup.querySelector('.wx-mention-item.active');
  if (activeEl) {
    activeEl.scrollIntoView({ block: 'nearest' });
  }
}

function closeAvatarContextMenu() {
  const menu = document.getElementById('wx-avatar-context-menu');
  if (!menu) return;
  menu.classList.remove('open');
  menu.innerHTML = '';
}

function isAgentWorking(agentName) {
  if (!agentName) return false;
  if (uiState.activeChatType === 'dm') {
    return Boolean(
      uiState.activeDm &&
        uiState.activeDm.agentName === agentName &&
        uiState.activeDm.activeSession?.isPending,
    );
  }
  return Boolean((uiState.activeGroup?.pendingAgents || []).includes(agentName));
}

async function stopAgentWork(agentName) {
  if (!agentName) return;
  try {
    const args =
      uiState.activeChatType === 'dm'
        ? {
            scope: 'dm',
            dmId: uiState.activeDmId,
            sessionId: uiState.activeDm?.activeSessionId || '',
          }
        : {
            scope: 'group',
            groupId: uiState.activeGroupId,
            sessionId: uiState.activeGroup?.activeSessionId || '',
            agentName,
          };
    const res = await app.callServerTool({
      name: 'gc_stop_agent',
      arguments: args,
    });
    if (res?.structuredContent) {
      updateState(res.structuredContent);
    }
    setTimeout(() => refreshState(), 250);
  } catch (err) {
    setComposerError(`终止失败：${err?.message || '未知错误'}`);
  }
}

function openAvatarContextMenu(agentName, clientX, clientY) {
  const menu = document.getElementById('wx-avatar-context-menu');
  if (!menu || !agentName) return;

  const isGroup = uiState.activeChatType === 'group';
  const working = isAgentWorking(agentName);
  if (!isGroup && !working) return;

  menu.innerHTML = '';

  if (isGroup) {
    const mentionBtn = document.createElement('button');
    mentionBtn.className = 'wx-context-menu-item';
    mentionBtn.type = 'button';
    mentionBtn.textContent = `@ ${agentName}`;
    mentionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAvatarContextMenu();
      insertMention(agentName);
    });
    menu.appendChild(mentionBtn);
  }

  if (working) {
    const stopBtn = document.createElement('button');
    stopBtn.className = 'wx-context-menu-item danger';
    stopBtn.type = 'button';
    stopBtn.textContent = '终止工作';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAvatarContextMenu();
      stopAgentWork(agentName);
    });
    menu.appendChild(stopBtn);
  }

  menu.style.left = '0px';
  menu.style.top = '0px';
  menu.classList.add('open');

  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.min(clientX, maxX)}px`;
  menu.style.top = `${Math.min(clientY, maxY)}px`;
}

function insertMention(agentName) {
  const input = document.getElementById('composer-input');
  if (!input) return;
  const token = `@${agentName} `;
  if (!input.value.includes(token)) {
    input.value = (input.value ? input.value.trimEnd() + ' ' : '') + token;
  }
  input.focus();
  syncSendButtonState();
}

function syncSendButtonState() {
  const input = document.getElementById('composer-input');
  const sendBtn = document.getElementById('send-btn');
  if (!sendBtn || !input) return;
  const hasContent =
    input.value.trim().length > 0 || (uiState.pendingAttachments || []).length > 0;
  sendBtn.disabled = uiState.sending || !hasContent;
  sendBtn.classList.toggle('ready', hasContent && !uiState.sending);
}

function scrollToBottom() {
  const list = document.getElementById('message-list');
  if (list) {
    list.scrollTop = list.scrollHeight;
  }
}

function renderMosaicHtml(avatars) {
  const list =
    Array.isArray(avatars) && avatars.length > 0
      ? avatars.slice(0, 9)
      : [{ name: '', avatarText: '群', avatarColor: '#07c160' }];
  const colsClass = list.length <= 1 ? 'cols-1' : list.length <= 4 ? 'cols-2' : 'cols-3';
  const cells = list
    .map((a) => {
      const av = a.name
        ? resolveContactAvatar(a.name, a.avatarText, a.avatarColor)
        : { avatarText: a.avatarText || '群', avatarColor: a.avatarColor || '#07c160', avatarImageUrl: '' };
      return `<div class="wx-mosaic-cell" style="background:${escapeHtml(av.avatarColor)}">${renderAvatarContent(av)}</div>`;
    })
    .join('');
  return `<div class="wx-mosaic ${colsClass}">${cells}</div>`;
}

let shellMounted = false;

function mountShell() {
  if (shellMounted) return;
  shellMounted = true;
  const root = document.getElementById('root');
  root.innerHTML = `
    <div class="wx-shell">
      <aside class="wx-left-pane" id="wx-left-pane">
        <div class="wx-left-top">
          <div class="wx-search-wrap">
            <svg class="wx-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="7"></circle>
              <path d="M20 20l-3.5-3.5" stroke-linecap="round"></path>
            </svg>
            <input id="wx-search-input" class="wx-search-input" type="text" placeholder="搜索" />
          </div>
          <div class="wx-plus-wrap" id="wx-plus-wrap">
            <button class="wx-create-group-btn" id="wx-create-group-btn" type="button" title="发起群聊 / 添加好友">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M12 5v14M5 12h14" stroke-linecap="round"></path>
              </svg>
            </button>
            <div class="wx-plus-menu" id="wx-plus-menu">
              <button class="wx-plus-menu-item" id="wx-menu-create-group" type="button">发起群聊</button>
              <button class="wx-plus-menu-item" id="wx-menu-add-friend" type="button">添加好友</button>
            </div>
          </div>
        </div>
        <div class="wx-group-list" id="wx-group-list"></div>
      </aside>

      <div class="wx-main">
        <header class="wx-topbar">
          <div class="wx-topbar-left">
            <button class="wx-icon-btn" id="toggle-left-btn" type="button" title="展开/收起会话列表">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
                <path d="M9 4v16"></path>
              </svg>
            </button>
            <div class="wx-title-wrap editable" id="wx-title-wrap" title="点击修改群名称">
              <div class="wx-title" id="wx-title">Agent 群聊 (1)</div>
              <button class="wx-title-edit-btn" id="wx-title-edit-btn" type="button" title="修改群名称" aria-label="修改群名称">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 20h9"></path>
                  <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"></path>
                </svg>
              </button>
            </div>
            <span class="wx-topbar-badge" id="wx-topbar-badge" style="display:none"></span>
          </div>
          <button class="wx-icon-btn" id="toggle-right-btn" type="button" title="群成员与群文件">···</button>
        </header>

        <div class="wx-workspace">
          <section class="wx-chat-col">
            <main class="wx-message-list" id="message-list"></main>
            <div class="wx-permission-bar" id="permission-bar"></div>
            <div class="wx-freemode-bar" id="freemode-bar"></div>
            <div class="wx-typing" id="typing-bar"></div>
            <footer class="wx-composer" id="wx-composer">
              <div class="wx-mention-popup" id="wx-mention-popup"></div>
              <div class="wx-composer-toolbar">
                <button class="wx-tool-btn" id="wx-pick-image-btn" type="button" title="发送图片（支持粘贴截图或拖入）">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2.5"></rect>
                    <circle cx="8.5" cy="9.5" r="1.5"></circle>
                    <path d="M21 16l-5-5-6 6-3-3-4 4"></path>
                  </svg>
                </button>
                <button class="wx-tool-btn" id="wx-pick-file-btn" type="button" title="发送文件（支持拖入，单文件最大 5 MB）">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                  </svg>
                </button>
                <span class="wx-composer-error" id="wx-composer-error"></span>
                <input id="wx-composer-image-input" type="file" accept="image/*" multiple style="display:none" />
                <input id="wx-composer-file-input" type="file" multiple style="display:none" />
              </div>
              <div class="wx-composer-attachments" id="wx-composer-attachments"></div>
              <textarea
                id="composer-input"
                class="wx-textarea"
                placeholder="输入消息，输入 @ 可选择群成员，Enter 发送"
              ></textarea>
              <div class="wx-composer-footer">
                <button id="send-btn" class="wx-send-btn" type="button" disabled>发送</button>
              </div>
            </footer>
          </section>

          <aside class="wx-sidebar" id="wx-sidebar">
            <div id="wx-sidebar-group" style="display:flex;flex-direction:column;gap:16px;">
              <div class="wx-member-grid" id="wx-member-grid"></div>
              <div class="wx-divider"></div>
              <div class="wx-announcement-box" id="wx-group-name-box" title="点击修改群名称">
                <div class="wx-section-title">群聊名称</div>
                <div class="wx-announcement-row">
                  <div class="wx-group-name-preview" id="wx-group-name-preview">Agent 群聊</div>
                  <span class="wx-chevron">&rsaquo;</span>
                </div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-announcement-box" id="wx-announcement-box" title="点击编辑群公告（项目级 AGENTS.md）">
                <div class="wx-section-title">群公告</div>
                <div class="wx-announcement-row">
                  <div class="wx-announcement-preview empty" id="wx-announcement-preview">群主未设置</div>
                  <span class="wx-chevron">&rsaquo;</span>
                </div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-announcement-box" id="wx-group-workspace-box" title="点击设置本群工作区目录（选填）">
                <div class="wx-section-title">工作区</div>
                <div class="wx-announcement-row">
                  <div class="wx-workspace-preview empty" id="wx-group-workspace-preview">未指定（使用默认工作区）</div>
                  <span class="wx-chevron">&rsaquo;</span>
                </div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-switch-box" id="wx-group-freemode-box">
                <div class="wx-switch-title-row">
                  <div class="wx-section-title">自由讨论模式</div>
                  <span class="wx-help-tip" id="wx-group-freemode-help" tabindex="0" role="note" aria-label="自由讨论模式说明" data-tooltip="开启后不带 @ 时由成员举手摇色子自由接力讨论（最多 6 轮），带 @ 仍直接唤起对应成员。">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10"></circle>
                      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path>
                      <line x1="12" y1="17" x2="12.01" y2="17"></line>
                    </svg>
                  </span>
                </div>
                <div class="wx-switch-controls">
                  <button class="wx-switch-gear-btn" id="wx-group-freemode-config-btn" type="button" title="配置自由讨论参数" aria-label="配置自由讨论参数">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="12" cy="12" r="3"></circle>
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                    </svg>
                  </button>
                  <button class="wx-switch" id="wx-group-freemode-toggle" type="button" role="switch" aria-checked="false" aria-label="自由讨论模式">
                    <span class="wx-switch-knob"></span>
                  </button>
                </div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-switch-box" id="wx-group-unrestricted-box">
                <div class="wx-switch-title-row">
                  <div class="wx-section-title">无限制模式</div>
                  <span class="wx-help-tip" tabindex="0" role="note" aria-label="无限制模式说明" data-tooltip="开启后自动通过所有权限申请，新建群聊也将默认开启。">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10"></circle>
                      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path>
                      <line x1="12" y1="17" x2="12.01" y2="17"></line>
                    </svg>
                  </span>
                </div>
                <button class="wx-switch" id="wx-group-unrestricted-toggle" type="button" role="switch" aria-checked="false" aria-label="无限制模式">
                  <span class="wx-switch-knob"></span>
                </button>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-switch-box" id="wx-group-notify-box">
                <div class="wx-switch-title-row">
                  <div class="wx-section-title">桌面通知与铃声</div>
                </div>
                <button class="wx-switch on" id="wx-group-notify-toggle" type="button" role="switch" aria-checked="true" aria-label="桌面通知与铃声">
                  <span class="wx-switch-knob"></span>
                </button>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-sessions-section">
                <div class="wx-files-header">
                  <span class="wx-section-title" id="wx-group-sessions-title">会话 (1)</span>
                  <button class="wx-upload-link" id="wx-group-new-session-btn" type="button">+ 新建</button>
                </div>
                <div class="wx-sessions-list" id="wx-group-sessions-list"></div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-files-section">
                <div class="wx-files-header">
                  <span class="wx-section-title" id="wx-files-title">群文件 (0)</span>
                  <div class="wx-files-header-actions">
                    <button class="wx-upload-link" id="wx-open-files-dir-btn" type="button" title="在资源管理器中打开群文件目录">目录</button>
                    <button class="wx-upload-link" id="wx-upload-btn" type="button">+ 上传</button>
                  </div>
                </div>
                <div class="wx-files-list" id="wx-files-list"></div>
              </div>
            </div>

            <div id="wx-sidebar-dm" style="display:none;flex-direction:column;gap:16px;">
              <div class="wx-dm-profile" id="wx-dm-profile"></div>
              <div class="wx-divider"></div>
              <div class="wx-announcement-box" id="wx-dm-workspace-box" title="点击设置当前私聊会话的工作区目录（选填）">
                <div class="wx-section-title">工作区</div>
                <div class="wx-announcement-row">
                  <div class="wx-workspace-preview empty" id="wx-dm-workspace-preview">未指定（使用默认工作区）</div>
                  <span class="wx-chevron">&rsaquo;</span>
                </div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-switch-box" id="wx-dm-unrestricted-box">
                <div class="wx-switch-title-row">
                  <div class="wx-section-title">无限制模式</div>
                  <span class="wx-help-tip" tabindex="0" role="note" aria-label="无限制模式说明" data-tooltip="开启后自动通过当前私聊的所有权限申请。">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10"></circle>
                      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path>
                      <line x1="12" y1="17" x2="12.01" y2="17"></line>
                    </svg>
                  </span>
                </div>
                <button class="wx-switch" id="wx-dm-unrestricted-toggle" type="button" role="switch" aria-checked="false" aria-label="无限制模式">
                  <span class="wx-switch-knob"></span>
                </button>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-switch-box" id="wx-dm-notify-box">
                <div class="wx-switch-title-row">
                  <div class="wx-section-title">桌面通知与铃声</div>
                </div>
                <button class="wx-switch on" id="wx-dm-notify-toggle" type="button" role="switch" aria-checked="true" aria-label="桌面通知与铃声">
                  <span class="wx-switch-knob"></span>
                </button>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-sessions-section">
                <div class="wx-files-header">
                  <span class="wx-section-title" id="wx-dm-sessions-title">会话 (0)</span>
                  <button class="wx-upload-link" id="wx-dm-new-session-btn" type="button">+ 新建</button>
                </div>
                <div class="wx-sessions-list" id="wx-dm-sessions-list"></div>
              </div>
              <div class="wx-divider"></div>
              <div class="wx-files-section">
                <div class="wx-files-header">
                  <span class="wx-section-title" id="wx-dm-files-title">历史文件 (0)</span>
                </div>
                <div class="wx-files-list" id="wx-dm-files-list"></div>
              </div>
            </div>
          </aside>
        </div>
      </div>

      <div id="modal-root"></div>
      <div class="wx-context-menu" id="wx-avatar-context-menu"></div>
      <div class="wx-floating-tooltip" id="wx-floating-tooltip" role="tooltip"></div>
    </div>
  `;

  document.getElementById('toggle-left-btn').addEventListener('click', () => {
    uiState.leftOpen = !uiState.leftOpen;
    renderLeftPane();
  });

  document.getElementById('toggle-right-btn').addEventListener('click', () => {
    uiState.rightOpen = !uiState.rightOpen;
    renderRightSidebar();
  });

  const plusBtn = document.getElementById('wx-create-group-btn');
  const plusMenu = document.getElementById('wx-plus-menu');
  plusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    uiState.plusMenuOpen = !uiState.plusMenuOpen;
    plusMenu.classList.toggle('open', uiState.plusMenuOpen);
  });

  document.addEventListener('click', (e) => {
    if (uiState.plusMenuOpen && !e.target.closest('#wx-plus-wrap')) {
      uiState.plusMenuOpen = false;
      plusMenu.classList.remove('open');
    }
    if (
      uiState.mentionOpen &&
      !e.target.closest('#wx-mention-popup') &&
      !e.target.closest('#composer-input')
    ) {
      closeMentionPopup();
    }
    if (!e.target.closest('#wx-avatar-context-menu')) {
      closeAvatarContextMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAvatarContextMenu();
    }
  });

  document.getElementById('message-list').addEventListener('scroll', () => {
    closeAvatarContextMenu();
  });

  document.getElementById('wx-menu-create-group').addEventListener('click', () => {
    uiState.plusMenuOpen = false;
    plusMenu.classList.remove('open');
    uiState.modal = 'create_group';
    renderModal();
  });

  document.getElementById('wx-menu-add-friend').addEventListener('click', async () => {
    uiState.plusMenuOpen = false;
    plusMenu.classList.remove('open');
    uiState.modal = 'add_friend';
    renderModal();
    await refreshState();
  });

  document.getElementById('wx-group-new-session-btn').addEventListener('click', () => {
    createGroupSession();
  });

  document.getElementById('wx-dm-new-session-btn').addEventListener('click', () => {
    createDmSession();
  });

  document.getElementById('wx-title-wrap').addEventListener('click', () => {
    if (uiState.activeChatType === 'group' && uiState.activeGroupId) {
      openRenameGroupModal(uiState.activeGroupId);
    }
  });

  document.getElementById('wx-group-name-box').addEventListener('click', () => {
    openRenameGroupModal(uiState.activeGroupId);
  });

  document.getElementById('wx-announcement-box').addEventListener('click', () => {
    uiState.modal = 'edit_announcement';
    renderModal();
  });

  document.getElementById('wx-group-workspace-box').addEventListener('click', () => {
    uiState.workspaceModalScope = 'group';
    uiState.modal = 'edit_workspace';
    renderModal();
  });

  document.getElementById('wx-group-freemode-config-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    uiState.modal = 'free_mode_config';
    renderModal();
  });

  document.getElementById('wx-group-freemode-box').addEventListener('click', (e) => {
    if (e.target.closest('#wx-group-freemode-config-btn') || e.target.closest('.wx-help-tip')) return;
    setFreeMode(!uiState.activeGroup.freeMode);
  });

  document.getElementById('wx-group-unrestricted-box').addEventListener('click', (e) => {
    if (e.target.closest('.wx-help-tip')) return;
    setUnrestrictedMode('group', !uiState.activeGroup.unrestrictedMode);
  });

  document.getElementById('wx-group-notify-box').addEventListener('click', () => {
    setNotificationsEnabled(!uiState.notificationsEnabled);
  });

  document.getElementById('wx-dm-workspace-box').addEventListener('click', () => {
    uiState.workspaceModalScope = 'dm';
    uiState.modal = 'edit_workspace';
    renderModal();
  });

  document.getElementById('wx-dm-unrestricted-box').addEventListener('click', (e) => {
    if (e.target.closest('.wx-help-tip')) return;
    if (!uiState.activeDm) return;
    setUnrestrictedMode('dm', !uiState.activeDm.unrestrictedMode);
  });

  // Floating tooltip for circled '?' help icons
  const floatingTip = document.getElementById('wx-floating-tooltip');
  const showFloatingTip = (target) => {
    const text = target?.dataset?.tooltip;
    if (!floatingTip || !text) return;
    floatingTip.textContent = text;
    floatingTip.classList.add('visible');
    const rect = target.getBoundingClientRect();
    const tipRect = floatingTip.getBoundingClientRect();
    const gap = 8;
    const pad = 8;
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - tipRect.width - pad));
    let top = rect.top - tipRect.height - gap;
    if (top < pad) {
      top = rect.bottom + gap;
    }
    floatingTip.style.left = `${Math.round(left)}px`;
    floatingTip.style.top = `${Math.round(top)}px`;
  };
  const hideFloatingTip = () => {
    if (floatingTip) floatingTip.classList.remove('visible');
  };
  document.querySelectorAll('.wx-help-tip').forEach((el) => {
    el.addEventListener('mouseenter', () => showFloatingTip(el));
    el.addEventListener('mouseleave', hideFloatingTip);
    el.addEventListener('focus', () => showFloatingTip(el));
    el.addEventListener('blur', hideFloatingTip);
  });
  const rightSidebarEl = document.getElementById('wx-sidebar');
  if (rightSidebarEl) {
    rightSidebarEl.addEventListener('scroll', hideFloatingTip, { passive: true });
  }
  window.addEventListener('blur', hideFloatingTip);

  document.getElementById('wx-dm-notify-box').addEventListener('click', () => {
    setNotificationsEnabled(!uiState.notificationsEnabled);
  });

  document.getElementById('wx-open-files-dir-btn').addEventListener('click', () => {
    revealFile('group', '', true);
  });

  document.getElementById('wx-upload-btn').addEventListener('click', () => {
    uiState.modal = 'upload_file';
    renderModal();
  });

  const searchInput = document.getElementById('wx-search-input');
  searchInput.addEventListener('input', () => {
    uiState.searchQuery = searchInput.value.trim().toLowerCase();
    renderLeftPane();
  });

  const imgInput = document.getElementById('wx-composer-image-input');
  const fileInput = document.getElementById('wx-composer-file-input');
  document.getElementById('wx-pick-image-btn').addEventListener('click', () => {
    imgInput.value = '';
    imgInput.click();
  });
  document.getElementById('wx-pick-file-btn').addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });
  imgInput.addEventListener('change', () => {
    if (imgInput.files?.length) addFilesToComposer(imgInput.files);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) addFilesToComposer(fileInput.files);
  });

  const composerEl = document.getElementById('wx-composer');
  composerEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    composerEl.classList.add('drag-over');
  });
  composerEl.addEventListener('dragleave', (e) => {
    if (!composerEl.contains(e.relatedTarget)) {
      composerEl.classList.remove('drag-over');
    }
  });
  composerEl.addEventListener('drop', (e) => {
    e.preventDefault();
    composerEl.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      addFilesToComposer(e.dataTransfer.files);
    }
  });

  const input = document.getElementById('composer-input');
  input.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const pastedFiles = items
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      addFilesToComposer(pastedFiles, { pasted: true });
    }
  });
  input.addEventListener('input', () => {
    setComposerError('');
    syncSendButtonState();
    updateMentionStateFromInput();
  });
  input.addEventListener('click', () => updateMentionStateFromInput());
  input.addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      updateMentionStateFromInput();
    }
  });
  input.addEventListener('keydown', (e) => {
    if (uiState.mentionOpen && uiState.mentionCandidates.length > 0 && !e.isComposing) {
      const len = uiState.mentionCandidates.length;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        uiState.mentionActiveIdx = (uiState.mentionActiveIdx + 1) % len;
        renderMentionPopup();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        uiState.mentionActiveIdx = (uiState.mentionActiveIdx - 1 + len) % len;
        renderMentionPopup();
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const chosen = uiState.mentionCandidates[uiState.mentionActiveIdx];
        if (chosen) selectMentionCandidate(chosen.name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionPopup();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  document.getElementById('send-btn').addEventListener('click', () => sendMessage());
}

function formatGroupPendingSummary(pendingAgents, pendingActivities) {
  const activities = Array.isArray(pendingActivities) ? pendingActivities : [];
  const agents = Array.isArray(pendingAgents) ? pendingAgents : [];
  if (activities.length > 0) {
    const first = activities[0];
    const status = first.status || '正在思考…';
    if (activities.length === 1) {
      return `${first.agentName} ${status}`;
    }
    return `${first.agentName} ${status} 等 ${activities.length} 人`;
  }
  if (agents.length > 0) {
    return `${agents.join('、')} 正在思考…`;
  }
  return '';
}

function renderLeftPane() {
  const pane = document.getElementById('wx-left-pane');
  const listEl = document.getElementById('wx-group-list');
  if (!pane || !listEl) return;

  pane.classList.toggle('hidden', !uiState.leftOpen);

  const q = uiState.searchQuery;
  const sourceList =
    Array.isArray(uiState.chatList) && uiState.chatList.length > 0
      ? uiState.chatList
      : uiState.groups.map((g) => ({ type: 'group', ...g }));

  const filtered = sourceList.filter((entry) => {
    if (!q) return true;
    return (
      (entry.name || '').toLowerCase().includes(q) ||
      (entry.lastPreview || '').toLowerCase().includes(q)
    );
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="wx-left-empty">没有匹配的会话</div>`;
    return;
  }

  listEl.innerHTML = '';
  for (const entry of filtered) {
    const isDm = entry.type === 'dm';
    const isActive = isDm
      ? uiState.activeChatType === 'dm' && entry.id === uiState.activeDmId
      : uiState.activeChatType === 'group' && entry.id === uiState.activeGroupId;

    const item = document.createElement('div');
    item.className = `wx-group-item${isActive ? ' active' : ''}`;

    const unreadHtml =
      entry.unreadCount > 1
        ? `<span class="wx-unread-badge">${entry.unreadCount > 99 ? '99+' : entry.unreadCount}</span>`
        : entry.unreadCount === 1
          ? `<span class="wx-unread-badge dot"></span>`
          : '';

    let isTyping = false;
    let previewText = '';
    let avatarHtml = '';
    let canDelete = true;
    let deleteTitle = '删除';

    if (isDm) {
      isTyping = Boolean(entry.isPending);
      previewText = isTyping
        ? entry.pendingActivity?.status || '正在思考…'
        : entry.lastPreview || '暂无消息';
      const dmAv = resolveContactAvatar(entry.agentName || entry.name, entry.avatarText, entry.avatarColor);
      avatarHtml = `<div class="wx-dm-list-avatar" style="background:${escapeHtml(dmAv.avatarColor)}">${renderAvatarContent(dmAv)}</div>`;
      canDelete = true;
      deleteTitle = '删除好友对话';
    } else {
      isTyping = Array.isArray(entry.pendingAgents) && entry.pendingAgents.length > 0;
      previewText = isTyping
        ? formatGroupPendingSummary(entry.pendingAgents, entry.pendingActivities)
        : entry.lastPreview || '暂无消息';
      avatarHtml = renderMosaicHtml(entry.avatars);
      canDelete = uiState.groups.length > 1;
      deleteTitle = '删除群聊';
    }

    item.innerHTML = `
      <div class="wx-mosaic-wrap">
        ${avatarHtml}
        ${unreadHtml}
      </div>
      <div class="wx-group-meta">
        <div class="wx-group-row-top">
          <div class="wx-group-name">${escapeHtml(entry.name)}</div>
          <div class="wx-group-time">${escapeHtml(formatListTime(entry.updatedAt))}</div>
        </div>
        <div class="wx-group-row-bottom">
          <div class="wx-group-preview${isTyping ? ' typing' : ''}">${escapeHtml(previewText)}</div>
          <div class="wx-group-actions">
            ${!isDm ? `<button class="wx-group-rename" type="button" title="修改群名称" aria-label="修改群名称"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"></path></svg></button>` : ''}
            ${canDelete ? `<button class="wx-group-del" type="button" title="${deleteTitle}">&times;</button>` : ''}
          </div>
        </div>
      </div>
    `;

    item.addEventListener('click', (e) => {
      if (e.target.closest('.wx-group-actions')) return;
      if (isDm) {
        if (uiState.activeChatType !== 'dm' || entry.id !== uiState.activeDmId) {
          selectDm(entry.id);
        } else if (window.innerWidth <= 780) {
          uiState.leftOpen = false;
          renderLeftPane();
        }
      } else {
        if (uiState.activeChatType !== 'group' || entry.id !== uiState.activeGroupId) {
          selectGroup(entry.id);
        } else if (window.innerWidth <= 780) {
          uiState.leftOpen = false;
          renderLeftPane();
        }
      }
    });

    const renameBtn = item.querySelector('.wx-group-rename');
    if (renameBtn) {
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openRenameGroupModal(entry.id);
      });
    }

    const delBtn = item.querySelector('.wx-group-del');
    if (delBtn) {
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isDm) {
          deleteDm(entry.id);
        } else {
          deleteGroup(entry.id);
        }
      });
    }

    listEl.appendChild(item);
  }
}

function renderTopbar() {
  const titleWrap = document.getElementById('wx-title-wrap');
  const titleEl = document.getElementById('wx-title');
  const titleEditBtn = document.getElementById('wx-title-edit-btn');
  const badgeEl = document.getElementById('wx-topbar-badge');
  const toggleRightBtn = document.getElementById('toggle-right-btn');
  const composer = document.getElementById('composer-input');
  if (!titleEl) return;

  if (uiState.activeChatType === 'dm' && uiState.activeDm) {
    titleEl.textContent = uiState.activeDm.agentName;
    if (titleWrap) {
      titleWrap.classList.remove('editable');
      titleWrap.title = '';
    }
    if (titleEditBtn) titleEditBtn.style.display = 'none';
    const sess = uiState.activeDm.activeSession;
    if (badgeEl) {
      if (sess?.mode === 'from_group' && sess.sourceGroupName) {
        badgeEl.textContent = `来自「${sess.sourceGroupName}」`;
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }
    if (toggleRightBtn) toggleRightBtn.title = '会话与历史文件';
    if (composer) composer.placeholder = `发消息给 ${uiState.activeDm.agentName}，Enter 发送`;
  } else {
    const totalCount = uiState.activeGroup.members.length + 1;
    titleEl.textContent = `${uiState.activeGroup.name} (${totalCount})`;
    if (titleWrap) {
      titleWrap.classList.add('editable');
      titleWrap.title = '点击修改群名称';
    }
    if (titleEditBtn) titleEditBtn.style.display = 'inline-flex';
    if (badgeEl) {
      if (uiState.activeGroup.freeMode) {
        badgeEl.textContent = '自由模式';
        badgeEl.style.display = 'inline-block';
      } else {
        badgeEl.style.display = 'none';
      }
    }
    if (toggleRightBtn) toggleRightBtn.title = '群成员与群文件';
    if (composer) composer.placeholder = '输入消息，输入 @ 可选择群成员，Enter 发送';
  }
}

function renderRightSidebar() {
  const sidebar = document.getElementById('wx-sidebar');
  const groupWrap = document.getElementById('wx-sidebar-group');
  const dmWrap = document.getElementById('wx-sidebar-dm');
  if (!sidebar || !groupWrap || !dmWrap) return;

  sidebar.classList.toggle('hidden', !uiState.rightOpen);

  if (uiState.activeChatType === 'dm' && uiState.activeDm) {
    groupWrap.style.display = 'none';
    dmWrap.style.display = 'flex';
    renderDmRightSidebar();
    return;
  }

  groupWrap.style.display = 'flex';
  dmWrap.style.display = 'none';

  const grid = document.getElementById('wx-member-grid');
  const filesTitle = document.getElementById('wx-files-title');
  const filesList = document.getElementById('wx-files-list');
  if (!grid || !filesTitle || !filesList) return;

  grid.innerHTML = '';

  const meCell = document.createElement('div');
  meCell.className = 'wx-member-cell';
  meCell.innerHTML = `
    <div class="wx-member-avatar-wrap">
      <div class="wx-grid-avatar" style="background:#07c160">我</div>
    </div>
    <div class="wx-grid-name">我</div>
  `;
  grid.appendChild(meCell);

  for (const member of uiState.activeGroup.members) {
    const av = resolveContactAvatar(member.name, member.avatarText, member.avatarColor);
    const cell = document.createElement('div');
    cell.className = 'wx-member-cell';
    cell.title = member.isAdmin
      ? `${member.name}（群管理员）· 左键查看名片，右键 @ 提及`
      : `${member.name} · 左键查看名片，右键 @ 提及`;
    cell.innerHTML = `
      <div class="wx-member-avatar-wrap">
        <div class="wx-grid-avatar" style="background:${escapeHtml(av.avatarColor)}">${renderAvatarContent(av)}</div>
        <button class="wx-admin-badge${member.isAdmin ? ' active' : ''}" type="button" title="${member.isAdmin ? '取消群管理员' : '设为群管理员'}">管</button>
        <button class="wx-remove-badge" type="button" title="移出群聊">&times;</button>
      </div>
      <div class="wx-grid-name" title="点击 @${escapeHtml(member.name)}">${escapeHtml(member.name)}</div>
    `;
    const gridAvatar = cell.querySelector('.wx-grid-avatar');
    gridAvatar.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAvatarContextMenu();
      openAgentCard(member.name);
    });
    gridAvatar.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openAvatarContextMenu(member.name, e.clientX, e.clientY);
    });
    cell.querySelector('.wx-grid-name').addEventListener('click', (e) => {
      e.stopPropagation();
      insertMention(member.name);
    });
    cell.querySelector('.wx-admin-badge').addEventListener('click', (e) => {
      e.stopPropagation();
      setMemberAdmin(member.name, !member.isAdmin);
    });
    cell.querySelector('.wx-remove-badge').addEventListener('click', (e) => {
      e.stopPropagation();
      removeAgent(member.name);
    });
    grid.appendChild(cell);
  }

  const addCell = document.createElement('div');
  addCell.className = 'wx-member-cell';
  addCell.title = '拉 Custom Agent 入群';
  addCell.innerHTML = `
    <div class="wx-member-avatar-wrap">
      <button class="wx-add-tile" type="button" aria-label="添加">+</button>
    </div>
    <div class="wx-grid-name">添加</div>
  `;
  addCell.addEventListener('click', async () => {
    uiState.modal = 'invite';
    renderModal();
    await refreshState();
  });
  grid.appendChild(addCell);

  // Render Group Name preview
  const groupNameEl = document.getElementById('wx-group-name-preview');
  if (groupNameEl) {
    const gName = (uiState.activeGroup.name || '').trim() || 'Agent 群聊';
    groupNameEl.textContent = gName;
    groupNameEl.title = gName;
  }

  // Render Announcement preview
  const annEl = document.getElementById('wx-announcement-preview');
  if (annEl) {
    const annText = (uiState.activeGroup.announcement || '').trim();
    if (annText) {
      annEl.textContent = annText;
      annEl.classList.remove('empty');
    } else {
      annEl.textContent = '群主未设置（点击编写项目介绍）';
      annEl.classList.add('empty');
    }
  }

  // Render Group Workspace preview
  const wsEl = document.getElementById('wx-group-workspace-preview');
  if (wsEl) {
    const wsDir = (uiState.activeGroup.workspaceDir || '').trim();
    if (wsDir) {
      wsEl.textContent = wsDir;
      wsEl.classList.remove('empty');
      wsEl.title = wsDir;
    } else {
      wsEl.textContent = '未指定（使用默认工作区）';
      wsEl.classList.add('empty');
      wsEl.title = uiState.defaultWorkspaceDir || '';
    }
  }

  // Render Group Free Mode, Unrestricted Mode & Notification switches
  const grpFreeBtn = document.getElementById('wx-group-freemode-toggle');
  if (grpFreeBtn) {
    const on = Boolean(uiState.activeGroup.freeMode);
    grpFreeBtn.classList.toggle('on', on);
    grpFreeBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  const grpFreeHelp = document.getElementById('wx-group-freemode-help');
  if (grpFreeHelp) {
    const maxR = Number(uiState.activeGroup.freeModeMaxRounds) || 6;
    grpFreeHelp.dataset.tooltip = `开启后不带 @ 时由成员举手摇色子自由接力讨论（最多 ${maxR} 轮），带 @ 仍直接唤起对应成员。`;
  }
  const grpUnresBtn = document.getElementById('wx-group-unrestricted-toggle');
  if (grpUnresBtn) {
    const on = Boolean(uiState.activeGroup.unrestrictedMode);
    grpUnresBtn.classList.toggle('on', on);
    grpUnresBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  const grpNotifyBtn = document.getElementById('wx-group-notify-toggle');
  if (grpNotifyBtn) {
    const on = Boolean(uiState.notificationsEnabled);
    grpNotifyBtn.classList.toggle('on', on);
    grpNotifyBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  // Render Group Sessions
  const groupSessionsTitle = document.getElementById('wx-group-sessions-title');
  const groupSessionsList = document.getElementById('wx-group-sessions-list');
  if (groupSessionsTitle && groupSessionsList) {
    const gSessions = uiState.activeGroup.sessions || [];
    groupSessionsTitle.textContent = `会话 (${gSessions.length})`;
    groupSessionsList.innerHTML = '';

    for (const s of gSessions) {
      const isActive = s.id === uiState.activeGroup.activeSessionId;
      const item = document.createElement('div');
      item.className = `wx-session-item${isActive ? ' active' : ''}`;
      item.title = s.title || '默认会话';
      const isPending = Array.isArray(s.pendingAgents) && s.pendingAgents.length > 0;
      const metaRight = isPending
        ? `<span class="typing">${escapeHtml(formatGroupPendingSummary(s.pendingAgents, s.pendingActivities))}</span>`
        : `<span>${s.messageCount || 0} 条消息</span>`;
      item.innerHTML = `
        <div class="wx-session-top">
          <div class="wx-session-title">${escapeHtml(s.title || '默认会话')}</div>
        </div>
        <div class="wx-session-meta">
          <span>${escapeHtml(formatListTime(s.updatedAt))}</span>
          <span>·</span>
          ${metaRight}
        </div>
        <button class="wx-session-del" type="button" title="删除会话">&times;</button>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.wx-session-del')) return;
        if (s.id !== uiState.activeGroup.activeSessionId) {
          selectGroupSession(s.id);
        }
      });
      item.querySelector('.wx-session-del').addEventListener('click', (e) => {
        e.stopPropagation();
        deleteGroupSession(s.id);
      });
      groupSessionsList.appendChild(item);
    }
  }

  // Render Group Files
  const files = uiState.activeGroup.files || [];
  filesTitle.textContent = `群文件 (${files.length})`;
  filesList.innerHTML = '';

  if (files.length === 0) {
    filesList.innerHTML = `<div class="wx-files-empty">暂无群文件（你和 AI 均可上传，AI 会看到文件名与概要并按需读取）</div>`;
    return;
  }

  const folderSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

  for (const f of files) {
    const badge = getFileBadge(f.name);
    const item = document.createElement('div');
    item.className = 'wx-file-item';
    item.title = `${f.name}\n概要：${f.summary || '无'}`;
    item.innerHTML = `
      <div class="wx-file-mini-badge ${badge.cls}">${escapeHtml(badge.label)}</div>
      <div class="wx-file-item-body">
        <div class="wx-file-item-name">${escapeHtml(f.name)}</div>
        <div class="wx-file-item-summary">${escapeHtml(f.summary || '无概要')}</div>
        <div class="wx-file-item-meta">${escapeHtml(f.uploader)} · ${escapeHtml(formatBytes(f.size))}</div>
      </div>
      <div class="wx-file-actions">
        <button class="wx-file-reveal" type="button" title="在资源管理器中打开">${folderSvg}</button>
        <button class="wx-file-del" type="button" title="删除群文件">&times;</button>
      </div>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.wx-file-actions')) return;
      openFilePreview(f.id);
    });
    item.querySelector('.wx-file-reveal').addEventListener('click', (e) => {
      e.stopPropagation();
      revealFile('group', f.id, false);
    });
    item.querySelector('.wx-file-del').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteGroupFile(f.id);
    });
    filesList.appendChild(item);
  }
}

function renderDmRightSidebar() {
  const dm = uiState.activeDm;
  if (!dm) return;

  const profileEl = document.getElementById('wx-dm-profile');
  const dmWsEl = document.getElementById('wx-dm-workspace-preview');
  const sessionsTitle = document.getElementById('wx-dm-sessions-title');
  const sessionsList = document.getElementById('wx-dm-sessions-list');
  const filesTitle = document.getElementById('wx-dm-files-title');
  const filesList = document.getElementById('wx-dm-files-list');
  if (!profileEl || !sessionsTitle || !sessionsList || !filesTitle || !filesList) return;

  const dmProfAvInfo = resolveContactAvatar(dm.agentName, dm.avatarText, dm.avatarColor);
  profileEl.innerHTML = `
    <div class="wx-grid-avatar clickable" id="wx-dm-profile-avatar" title="点击查看名片 / 修改头像 / 角色配置" style="background:${escapeHtml(dmProfAvInfo.avatarColor)};flex-shrink:0;cursor:pointer;">${renderAvatarContent(dmProfAvInfo)}</div>
    <div class="wx-dm-profile-info">
      <div class="wx-dm-profile-name">
        <span>${escapeHtml(dm.agentName)}</span>
        <span class="agent-source-tag">${escapeHtml(dm.source || 'global')}</span>
      </div>
      <div class="wx-dm-profile-desc">${escapeHtml(dm.description || 'Custom Agent 好友')}</div>
    </div>
  `;
  const dmProfAv = document.getElementById('wx-dm-profile-avatar');
  if (dmProfAv) {
    dmProfAv.addEventListener('click', () => {
      closeAvatarContextMenu();
      openAgentCard(dm.agentName);
    });
    dmProfAv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openAvatarContextMenu(dm.agentName, e.clientX, e.clientY);
    });
  }

  if (dmWsEl) {
    const wsDir = (dm.activeSession?.workspaceDir || '').trim();
    if (wsDir) {
      dmWsEl.textContent = wsDir;
      dmWsEl.classList.remove('empty');
      dmWsEl.title = wsDir;
    } else {
      dmWsEl.textContent = '未指定（使用默认工作区）';
      dmWsEl.classList.add('empty');
      dmWsEl.title = uiState.defaultWorkspaceDir || '';
    }
  }

  const dmUnresBtn = document.getElementById('wx-dm-unrestricted-toggle');
  if (dmUnresBtn) {
    const on = Boolean(dm.unrestrictedMode);
    dmUnresBtn.classList.toggle('on', on);
    dmUnresBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  const dmNotifyBtn = document.getElementById('wx-dm-notify-toggle');
  if (dmNotifyBtn) {
    const on = Boolean(uiState.notificationsEnabled);
    dmNotifyBtn.classList.toggle('on', on);
    dmNotifyBtn.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  // Render Sessions
  const sessions = dm.sessions || [];
  sessionsTitle.textContent = `会话 (${sessions.length})`;
  sessionsList.innerHTML = '';

  for (const s of sessions) {
    const isActive = s.id === dm.activeSessionId;
    const item = document.createElement('div');
    item.className = `wx-session-item${isActive ? ' active' : ''}`;
    item.title = s.title || '新对话';
    const metaRight = s.isPending
      ? `<span class="typing">${escapeHtml(s.pendingActivity?.status || '正在思考…')}</span>`
      : `<span>${s.messageCount || 0} 条消息</span>`;
    item.innerHTML = `
      <div class="wx-session-top">
        <div class="wx-session-title">${escapeHtml(s.title || '新对话')}</div>
        ${s.mode === 'from_group' ? '<span class="wx-session-tag">群上下文</span>' : ''}
      </div>
      <div class="wx-session-meta">
        <span>${escapeHtml(formatListTime(s.updatedAt))}</span>
        <span>·</span>
        ${metaRight}
      </div>
      <button class="wx-session-del" type="button" title="删除会话">&times;</button>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.wx-session-del')) return;
      if (s.id !== dm.activeSessionId) {
        selectDmSession(s.id);
      }
    });
    item.querySelector('.wx-session-del').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteDmSession(s.id);
    });
    sessionsList.appendChild(item);
  }

  // Render Session Created Files
  const files = dm.activeSession?.files || [];
  filesTitle.textContent = `历史文件 (${files.length})`;
  filesList.innerHTML = '';

  if (files.length === 0) {
    filesList.innerHTML = `<div class="wx-files-empty">当前会话中 Agent 尚未创建文件</div>`;
    return;
  }

  const folderSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

  for (const f of files) {
    const badge = getFileBadge(f.name);
    const item = document.createElement('div');
    item.className = 'wx-file-item';
    item.title = `${f.name}\n路径：${f.path || ''}\n概要：${f.summary || '无'}`;
    item.innerHTML = `
      <div class="wx-file-mini-badge ${badge.cls}">${escapeHtml(badge.label)}</div>
      <div class="wx-file-item-body">
        <div class="wx-file-item-name">${escapeHtml(f.name)}</div>
        <div class="wx-file-item-summary">${escapeHtml(f.summary || '无概要')}</div>
        <div class="wx-file-item-meta">${escapeHtml(f.uploader || dm.agentName)} · ${escapeHtml(formatBytes(f.size))}</div>
      </div>
      <div class="wx-file-actions">
        <button class="wx-file-reveal" type="button" title="在资源管理器中打开">${folderSvg}</button>
        <button class="wx-file-del" type="button" title="删除历史文件">&times;</button>
      </div>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.wx-file-actions')) return;
      openDmFilePreview(f.id);
    });
    item.querySelector('.wx-file-reveal').addEventListener('click', (e) => {
      e.stopPropagation();
      revealFile('dm', f.id, false);
    });
    item.querySelector('.wx-file-del').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteDmFile(f.id);
    });
    filesList.appendChild(item);
  }
}

function getImageCacheKey(isDm, fileId) {
  if (isDm) {
    return `dm:${uiState.activeDmId}:${uiState.activeDm?.activeSessionId || ''}:${fileId}`;
  }
  return `group:${uiState.activeGroupId}:${fileId}`;
}

async function ensureChatImageLoaded(isDm, fileId) {
  const cacheKey = getImageCacheKey(isDm, fileId);
  if (imageDataCache.has(cacheKey)) return;
  imageDataCache.set(cacheKey, 'loading');

  try {
    const res = isDm
      ? await app.callServerTool({
          name: 'gc_dm_read_file',
          arguments: {
            dmId: uiState.activeDmId,
            sessionId: uiState.activeDm?.activeSessionId || '',
            fileId,
          },
        })
      : await app.callServerTool({
          name: 'gc_read_file',
          arguments: { groupId: uiState.activeGroupId, fileId },
        });

    const dataUrl = res?.structuredContent?.file?.imageDataUrl;
    if (dataUrl) {
      imageDataCache.set(cacheKey, dataUrl);
    } else {
      imageDataCache.set(cacheKey, 'error');
    }
  } catch {
    imageDataCache.set(cacheKey, 'error');
  }

  // Update matching image slots in place without full re-render flicker
  const listEl = document.getElementById('message-list');
  if (!listEl) return;
  const cached = imageDataCache.get(cacheKey);
  listEl.querySelectorAll(`.wx-chat-image-btn[data-cache-key="${CSS.escape(cacheKey)}"]`).forEach((btn) => {
    const imgName = btn.getAttribute('data-file-name') || '图片';
    if (cached && cached.startsWith('data:')) {
      btn.innerHTML = `<img class="wx-chat-image" src="${cached}" alt="${escapeHtml(imgName)}" />`;
    } else {
      btn.innerHTML = `<div class="wx-chat-image-placeholder">图片加载失败<br/>${escapeHtml(imgName)}</div>`;
    }
  });
}

function renderImagesHtml(images, isDm) {
  if (!Array.isArray(images) || images.length === 0) return '';
  return images
    .map((img) => {
      const cacheKey = getImageCacheKey(isDm, img.id);
      const cached = imageDataCache.get(cacheKey);
      let innerHtml = '';
      if (cached && cached.startsWith('data:')) {
        innerHtml = `<img class="wx-chat-image" src="${cached}" alt="${escapeHtml(img.name || '图片')}" />`;
      } else if (cached === 'error') {
        innerHtml = `<div class="wx-chat-image-placeholder">图片加载失败<br/>${escapeHtml(img.name || '')}</div>`;
      } else {
        innerHtml = `<div class="wx-chat-image-placeholder">加载图片中…</div>`;
      }
      return `
        <button
          class="wx-chat-image-btn"
          type="button"
          data-file-id="${escapeHtml(img.id)}"
          data-file-name="${escapeHtml(img.name || '图片')}"
          data-cache-key="${escapeHtml(cacheKey)}"
          title="${escapeHtml(img.summary || img.name || '点击查看大图')}"
        >${innerHtml}</button>
      `;
    })
    .join('');
}

function renderAttachmentsHtml(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  return attachments
    .map((a) => {
      const badge = getFileBadge(a.name);
      return `
        <button class="wx-file-card" type="button" data-file-id="${escapeHtml(a.id)}">
          <div class="wx-file-card-info">
            <div class="wx-file-card-name">${escapeHtml(a.name)}</div>
            <div class="wx-file-card-summary">${escapeHtml(a.summary || '点击查看详情')}</div>
            <div class="wx-file-card-size">${escapeHtml(formatBytes(a.size))}</div>
          </div>
          <div class="wx-file-badge ${badge.cls}">${escapeHtml(badge.label)}</div>
        </button>
      `;
    })
    .join('');
}

function renderQuestionnaireCardHtml(msg, isDm) {
  const q = msg?.questionnaire;
  if (!q) return '';
  const status = q.status || 'pending';
  const statusLabel =
    status === 'submitted' ? '已完成' : status === 'skipped' ? '已跳过' : '点击填写';
  const sourceLabel = q.sourceLabel || (isDm ? '确认问卷' : '群问卷');
  const qCount = Array.isArray(q.questions) ? q.questions.length : 0;

  let descText = q.description || '';
  if (status === 'submitted' && Array.isArray(q.answers) && q.answers.length > 0) {
    descText = q.answers
      .map((a, idx) => {
        const parts = [...(a.selected || [])];
        if (a.customText) parts.push(a.customText);
        return `${idx + 1}. ${parts.join('、') || '已填写'}`;
      })
      .join('；');
  } else if (status === 'skipped') {
    descText = `已跳过此问卷（共 ${qCount} 题）· 点击可查看题目`;
  }

  const thumbSvg =
    status === 'submitted'
      ? `<svg viewBox="0 0 56 56" width="54" height="54" aria-hidden="true">
          <defs>
            <linearGradient id="qDoneGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#10b981"/>
              <stop offset="100%" stop-color="#059669"/>
            </linearGradient>
          </defs>
          <rect width="56" height="56" rx="8" fill="url(#qDoneGrad)"/>
          <rect x="13" y="10" width="30" height="36" rx="4" fill="rgba(255,255,255,0.2)"/>
          <circle cx="28" cy="28" r="11" fill="#ffffff"/>
          <path d="M23 28.3l3.2 3.2 6.8-7" fill="none" stroke="#059669" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>`
      : status === 'skipped'
        ? `<svg viewBox="0 0 56 56" width="54" height="54" aria-hidden="true">
            <rect width="56" height="56" rx="8" fill="#64748b"/>
            <rect x="14" y="11" width="28" height="34" rx="4" fill="rgba(255,255,255,0.22)"/>
            <path d="M20 22h16M20 29h12M20 36h9" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"/>
          </svg>`
        : `<svg viewBox="0 0 56 56" width="54" height="54" aria-hidden="true">
            <defs>
              <linearGradient id="qPendingGrad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#2563eb"/>
                <stop offset="100%" stop-color="#0891b2"/>
              </linearGradient>
            </defs>
            <rect width="56" height="56" rx="8" fill="url(#qPendingGrad)"/>
            <rect x="13" y="12" width="30" height="34" rx="4" fill="#ffffff"/>
            <rect x="21" y="8" width="14" height="6" rx="2.5" fill="#93c5fd"/>
            <circle cx="20" cy="23" r="2.2" fill="#07c160"/>
            <path d="M25 23h12" stroke="#334155" stroke-width="2.2" stroke-linecap="round"/>
            <circle cx="20" cy="31" r="2.2" fill="#2563eb"/>
            <path d="M25 31h12" stroke="#64748b" stroke-width="2.2" stroke-linecap="round"/>
            <circle cx="20" cy="39" r="2.2" fill="#cbd5e1"/>
            <path d="M25 39h9" stroke="#94a3b8" stroke-width="2.2" stroke-linecap="round"/>
          </svg>`;

  const footerIcon = `<svg class="wx-survey-footer-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path><rect x="9" y="3" width="6" height="4" rx="1"></rect><path d="M9 12h6M9 16h4"></path></svg>`;

  return `
    <button
      class="wx-survey-card status-${escapeHtml(status)}"
      type="button"
      data-q-msg-id="${escapeHtml(msg.id)}"
      data-q-id="${escapeHtml(q.id || '')}"
      data-q-scope="${isDm ? 'dm' : 'group'}"
      title="${status === 'pending' ? '点击填写问卷' : '点击查看问卷结果'}"
    >
      <div class="wx-survey-title">${escapeHtml(q.title || sourceLabel)}</div>
      <div class="wx-survey-body">
        <div class="wx-survey-desc">${escapeHtml(descText)}</div>
        <div class="wx-survey-thumb">${thumbSvg}</div>
      </div>
      <div class="wx-survey-footer">
        <span class="wx-survey-source">${footerIcon}<span>${escapeHtml(sourceLabel)}</span></span>
        <span class="wx-survey-status status-${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
      </div>
    </button>
  `;
}

function makeForkButtonHtml(messageId) {
  if (!messageId) return '';
  return `<button class="wx-msg-fork-btn" type="button" data-fork-msg-id="${escapeHtml(messageId)}" title="从此处分叉为新会话" aria-label="从此处分叉为新会话"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="18" r="3"></circle><circle cx="6" cy="6" r="3"></circle><circle cx="18" cy="6" r="3"></circle><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"></path><path d="M12 12v3"></path></svg></button>`;
}

async function forkSessionFromMessage(messageId) {
  if (!messageId) return;
  try {
    const isDm = uiState.activeChatType === 'dm' && Boolean(uiState.activeDm);
    const args = isDm
      ? {
          scope: 'dm',
          dmId: uiState.activeDmId,
          sessionId: uiState.activeDm?.activeSessionId || '',
          messageId,
        }
      : {
          scope: 'group',
          groupId: uiState.activeGroupId,
          sessionId: uiState.activeGroup?.activeSessionId || '',
          messageId,
        };
    const res = await app.callServerTool({
      name: 'gc_fork_session',
      arguments: args,
    });
    if (res?.isError) {
      throw new Error(res.content?.[0]?.text || '分叉失败');
    }
    if (res?.structuredContent) {
      updateState(res.structuredContent);
      scrollToBottom();
    }
  } catch (err) {
    setComposerError(`分叉会话失败：${err?.message || '未知错误'}`);
  }
}

function renderMessages() {
  const listEl = document.getElementById('message-list');
  if (!listEl) return;

  const wasAtBottom =
    listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 60;

  const isDm = uiState.activeChatType === 'dm' && Boolean(uiState.activeDm);
  const msgs = isDm
    ? uiState.activeDm.activeSession?.messages || []
    : uiState.activeGroup.messages || [];

  if (msgs.length === 0) {
    if (isDm) {
      listEl.innerHTML = `
        <div class="wx-empty">
          已与 <strong>${escapeHtml(uiState.activeDm.agentName)}</strong> 开启私聊（无群聊规范限制）。<br/>
          直接在下方输入消息即可对话，可在右侧切换或新建会话。
        </div>
      `;
    } else {
      listEl.innerHTML = `
        <div class="wx-empty">
          点击右侧成员栏里的「+ 添加」拉 Custom Agent 入群，<br/>
          然后在下方输入消息即可开始群聊。
        </div>
      `;
    }
    return;
  }

  const chunks = [];
  let lastShownTs = 0;

  for (const m of msgs) {
    if (m.timestamp && m.timestamp - lastShownTs > 5 * 60 * 1000) {
      chunks.push(`<div class="wx-time-divider">${escapeHtml(formatChatTime(m.timestamp))}</div>`);
      lastShownTs = m.timestamp;
    }

    if (m.role === 'system') {
      chunks.push(`<div class="wx-system-notice">${escapeHtml(m.text)}</div>`);
      continue;
    }

    const imgHtml = renderImagesHtml(m.images, isDm);
    const attachHtml = renderAttachmentsHtml(m.attachments);

    const forkBtnHtml = makeForkButtonHtml(m.id);

    if (m.role === 'user') {
      const showBubble = Boolean(
        m.text && ((!attachHtml && !imgHtml) || !m.text.startsWith('上传了群文件：')),
      );
      chunks.push(`
        <div class="wx-msg-row user">
          <div class="wx-avatar user-avatar">我</div>
          <div class="wx-msg-content">
            ${showBubble ? `<div class="wx-bubble">${formatMessageHtml(m.text)}</div>` : ''}
            ${imgHtml}
            ${attachHtml}
          </div>
          ${forkBtnHtml}
        </div>
      `);
      continue;
    }

    const errClass = m.error ? ' error' : '';
    const progClass = m.isProgress ? ' progress' : '';
    const progressTag = m.isProgress ? `<span class="wx-progress-tag">进度</span>` : '';
    const hasText = Boolean(m.text && m.text.trim());
    const surveyHtml = renderQuestionnaireCardHtml(m, isDm);
    if (isDm) {
      const dmMsgAv = resolveContactAvatar(
        uiState.activeDm.agentName,
        m.avatarText || uiState.activeDm.avatarText,
        m.avatarColor || uiState.activeDm.avatarColor,
      );
      chunks.push(`
        <div class="wx-msg-row agent">
          <div class="wx-avatar clickable" data-agent-name="${escapeHtml(uiState.activeDm.agentName)}" title="点击查看名片 / 修改头像 / 角色配置" style="background:${escapeHtml(dmMsgAv.avatarColor)}">${renderAvatarContent(dmMsgAv)}</div>
          <div class="wx-msg-content">
            ${m.isProgress ? `<div class="wx-sender-name">${progressTag}</div>` : ''}
            ${hasText ? `<div class="wx-bubble${errClass}${progClass}">${formatMessageHtml(m.text)}</div>` : ''}
            ${surveyHtml}
            ${imgHtml}
            ${attachHtml}
          </div>
          ${forkBtnHtml}
        </div>
      `);
    } else {
      const adminTag = m.senderIsAdmin ? `<span class="wx-admin-tag">管理员</span>` : '';
      const grpMsgAv = resolveContactAvatar(m.sender, m.avatarText, m.avatarColor);
      chunks.push(`
        <div class="wx-msg-row agent">
          <div class="wx-avatar clickable" data-agent-name="${escapeHtml(m.sender)}" title="左键查看名片，右键 @ 提及" style="background:${escapeHtml(grpMsgAv.avatarColor)}">${renderAvatarContent(grpMsgAv)}</div>
          <div class="wx-msg-content">
            <div class="wx-sender-name"><span>${escapeHtml(m.sender)}</span>${adminTag}${progressTag}</div>
            ${hasText ? `<div class="wx-bubble${errClass}${progClass}">${formatMessageHtml(m.text)}</div>` : ''}
            ${surveyHtml}
            ${imgHtml}
            ${attachHtml}
          </div>
          ${forkBtnHtml}
        </div>
      `);
    }
  }

  listEl.innerHTML = chunks.join('');

  listEl.querySelectorAll('.wx-chat-image-btn').forEach((btn) => {
    const fid = btn.getAttribute('data-file-id');
    if (fid) {
      ensureChatImageLoaded(isDm, fid);
      btn.addEventListener('click', () => {
        if (isDm) {
          openDmFilePreview(fid);
        } else {
          openFilePreview(fid);
        }
      });
    }
  });

  listEl.querySelectorAll('.wx-file-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fid = btn.getAttribute('data-file-id');
      if (!fid) return;
      if (isDm) {
        openDmFilePreview(fid);
      } else {
        openFilePreview(fid);
      }
    });
  });

  listEl.querySelectorAll('.wx-survey-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mid = btn.getAttribute('data-q-msg-id');
      const qid = btn.getAttribute('data-q-id') || '';
      const scope = btn.getAttribute('data-q-scope') || (isDm ? 'dm' : 'group');
      if (mid) openQuestionnaireModal(scope, mid, qid);
    });
  });

  listEl.querySelectorAll('.wx-msg-fork-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const mid = btn.getAttribute('data-fork-msg-id');
      if (mid) forkSessionFromMessage(mid);
    });
  });

  listEl.querySelectorAll('.wx-avatar.clickable').forEach((av) => {
    av.addEventListener('click', () => {
      const agentName = av.getAttribute('data-agent-name');
      closeAvatarContextMenu();
      if (agentName) openAgentCard(agentName);
    });
    av.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const agentName = av.getAttribute('data-agent-name');
      if (agentName) openAvatarContextMenu(agentName, e.clientX, e.clientY);
    });
  });

  if (wasAtBottom) {
    listEl.scrollTop = listEl.scrollHeight;
  }
}

function formatPermissionOptionLabel(opt) {
  const kind = String(opt?.kind || '').toLowerCase();
  if (kind === 'allow_once') return '允许一次';
  if (kind === 'allow_always') return '总是允许';
  if (kind === 'reject_once') return '拒绝';
  if (kind === 'reject_always') return '总是拒绝';
  const raw = String(opt?.name || opt?.optionId || '');
  if (/^allow$/i.test(raw)) return '允许';
  if (/^deny$/i.test(raw)) return '拒绝';
  return raw;
}

function renderPermissionBar() {
  const bar = document.getElementById('permission-bar');
  if (!bar) return;

  const perms =
    uiState.activeChatType === 'dm' && uiState.activeDm
      ? uiState.activeDm.activeSession?.pendingPermissions || []
      : uiState.activeGroup?.pendingPermissions || [];

  if (!Array.isArray(perms) || perms.length === 0) {
    bar.innerHTML = '';
    bar.classList.remove('active');
    return;
  }

  bar.classList.add('active');
  bar.innerHTML = perms
    .map((p) => {
      const busy = Boolean(uiState.permissionSubmittingIds[p.id]);
      const btns = (p.options || [])
        .map((opt) => {
          const kind = String(opt.kind || '').toLowerCase();
          const cls =
            kind.startsWith('allow') || /^allow/i.test(opt.optionId)
              ? 'primary'
              : kind.startsWith('reject') || /^deny/i.test(opt.optionId)
                ? 'danger'
                : '';
          return `<button class="wx-perm-btn ${cls}" type="button" data-perm-id="${escapeHtml(p.id)}" data-option-id="${escapeHtml(opt.optionId)}" ${busy ? 'disabled' : ''}>${escapeHtml(formatPermissionOptionLabel(opt))}</button>`;
        })
        .join('');
      return `
        <div class="wx-perm-card">
          <div class="wx-perm-head">
            <span class="wx-perm-badge">权限确认</span>
            <span class="wx-perm-agent">${escapeHtml(p.agentName)}</span>
            <span class="wx-perm-summary">${escapeHtml(p.summary || p.toolName)}</span>
          </div>
          ${p.detail ? `<div class="wx-perm-detail" title="${escapeHtml(p.detail)}">${escapeHtml(p.detail)}</div>` : ''}
          <div class="wx-perm-actions">
            <button class="wx-perm-unrestricted-link" type="button" data-perm-scope="${escapeHtml(p.scope || 'group')}" ${busy ? 'disabled' : ''}>开启无限制模式</button>
            <div class="wx-perm-actions-right">${btns}</div>
          </div>
        </div>
      `;
    })
    .join('');

  bar.querySelectorAll('.wx-perm-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-perm-id');
      const oid = btn.getAttribute('data-option-id');
      if (pid && oid) respondPermission(pid, oid);
    });
  });

  bar.querySelectorAll('.wx-perm-unrestricted-link').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.getAttribute('data-perm-scope') || 'group';
      setUnrestrictedMode(scope, true);
    });
  });
}

function renderFreeModeBar() {
  const bar = document.getElementById('freemode-bar');
  if (!bar) return;

  if (uiState.activeChatType !== 'group' || !uiState.activeGroup?.freeMode) {
    bar.innerHTML = '';
    bar.classList.remove('active');
    return;
  }

  const st = uiState.activeGroup.freeModeStatus;
  if (!st || st.phase === 'idle' || !st.statusText) {
    bar.innerHTML = '';
    bar.classList.remove('active');
    return;
  }

  const bidsTip =
    Array.isArray(st.bids) && st.bids.length > 0
      ? st.bids
          .map((b) =>
            b.want
              ? `${b.agentName}：举手(权重${b.weight}${b.reason ? `，${b.reason}` : ''})`
              : `${b.agentName}：未举手${b.reason ? `(${b.reason})` : ''}`,
          )
          .join('\n')
      : st.statusText;

  const isRunning =
    st.phase === 'bidding' ||
    (st.phase === 'selected' && uiState.activeGroup.pendingAgents.length > 0);
  const canContinue = st.phase === 'exhausted' || st.phase === 'paused';

  bar.classList.add('active');
  bar.innerHTML = `
    <div class="wx-freemode-pill phase-${escapeHtml(st.phase)}" title="${escapeHtml(bidsTip)}">
      <span class="wx-freemode-dot"></span>
      <span class="wx-freemode-text">${escapeHtml(st.statusText)}</span>
      ${
        isRunning
          ? `<button class="wx-freemode-btn danger" id="wx-freemode-pause-btn" type="button">暂停接力</button>`
          : canContinue
            ? `<button class="wx-freemode-btn primary" id="wx-freemode-continue-btn" type="button">继续 +${st.maxRounds || uiState.activeGroup.freeModeMaxRounds || 6} 轮</button>`
            : ''
      }
    </div>
  `;

  const pauseBtn = bar.querySelector('#wx-freemode-pause-btn');
  if (pauseBtn) {
    pauseBtn.addEventListener('click', () => controlFreeMode('pause'));
  }
  const contBtn = bar.querySelector('#wx-freemode-continue-btn');
  if (contBtn) {
    contBtn.addEventListener('click', () => controlFreeMode('continue'));
  }
}

function renderTypingBar() {
  const bar = document.getElementById('typing-bar');
  if (!bar) return;

  let items = [];
  if (uiState.activeChatType === 'dm' && uiState.activeDm) {
    const sess = uiState.activeDm.activeSession;
    if (sess?.isPending) {
      items = [
        {
          agentName: uiState.activeDm.agentName,
          status: sess.pendingActivity?.status || '正在思考…',
          phase: sess.pendingActivity?.phase || 'thinking',
        },
      ];
    }
  } else {
    const activities = Array.isArray(uiState.activeGroup.pendingActivities)
      ? uiState.activeGroup.pendingActivities
      : [];
    if (activities.length > 0) {
      items = activities;
    } else if (uiState.activeGroup.pendingAgents.length > 0) {
      items = uiState.activeGroup.pendingAgents.map((agentName) => ({
        agentName,
        status: '正在思考…',
        phase: 'thinking',
      }));
    }
  }

  if (items.length === 0) {
    bar.innerHTML = '';
    bar.classList.remove('active');
    return;
  }

  bar.classList.add('active');
  bar.innerHTML = items
    .map((item) => {
      const phase = ['queued', 'thinking', 'tool', 'writing'].includes(item.phase)
        ? item.phase
        : 'thinking';
      const statusText = item.status || '正在思考…';
      const fullTip = `${item.agentName}：${statusText}`;
      return `<span class="wx-typing-item" title="${escapeHtml(fullTip)}"><span class="wx-typing-dot phase-${phase}"></span><span class="wx-typing-name">${escapeHtml(item.agentName)}</span><span class="wx-typing-sep">·</span><span class="wx-typing-text">${escapeHtml(statusText)}</span></span>`;
    })
    .join('');
}

function renderModal() {
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return;
  if (!uiState.modal) {
    modalRoot.innerHTML = '';
    return;
  }

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const close = () => {
    uiState.modal = null;
    uiState.editingFileSummary = false;
    uiState.previewPendingImage = null;
    renderModal();
  };
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  const card = document.createElement('div');
  card.className = `modal-card${uiState.modal === 'preview_file' || uiState.modal === 'preview_pending_image' || uiState.modal === 'edit_announcement' || uiState.modal === 'questionnaire' ? ' wide' : ''}`;

  if (uiState.modal === 'questionnaire') {
    const ref = uiState.activeQuestionnaire;
    const q = findQuestionnaireByRef(ref);
    if (!q) {
      uiState.modal = null;
      uiState.activeQuestionnaire = null;
      uiState.questionnaireDraft = null;
      modalRoot.innerHTML = '';
      return;
    }

    const isPending = q.status === 'pending';
    const questions = Array.isArray(q.questions) ? q.questions : [];
    if (
      !uiState.questionnaireDraft ||
      uiState.questionnaireDraft.messageId !== ref.messageId ||
      uiState.questionnaireDraft.answers.length !== questions.length
    ) {
      uiState.questionnaireDraft = {
        messageId: ref.messageId,
        answers: questions.map(() => ({ selected: [], useCustom: false, customText: '' })),
      };
    }
    const draftAnswers = uiState.questionnaireDraft.answers;

    const parseOptDisplay = (raw) => {
      const isRec = /^\(\s*Recommended\s*\)\s*/i.test(raw) || /^（\s*推荐\s*）\s*/i.test(raw);
      const clean = raw
        .replace(/^\(\s*Recommended\s*\)\s*/i, '')
        .replace(/^（\s*推荐\s*）\s*/i, '')
        .trim();
      return { clean: clean || raw, isRec };
    };

    const statusBadgeText =
      q.status === 'submitted' ? '已完成' : q.status === 'skipped' ? '已跳过' : '待填写';

    card.innerHTML = `
      <div class="modal-header">
        <div class="wx-q-modal-title-wrap">
          <span class="modal-title">${escapeHtml(q.title || q.sourceLabel || '群问卷')}</span>
          <span class="wx-q-modal-sub">${escapeHtml(q.agentName || '')} 发起 · ${escapeHtml(q.sourceLabel || '群问卷')} · ${statusBadgeText}</span>
        </div>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body wx-q-modal-body" id="wx-q-modal-body"></div>
      <div class="modal-footer wx-q-modal-footer">
        ${
          isPending
            ? `
              <button class="modal-btn" id="wx-q-skip-btn" type="button">跳过问卷</button>
              <div class="wx-q-footer-right">
                <span class="modal-error" id="wx-q-error"></span>
                <button class="modal-btn" id="wx-q-cancel-btn" type="button">取消</button>
                <button class="modal-btn primary" id="wx-q-submit-btn" type="button">提交问卷</button>
              </div>
            `
            : `<button class="modal-btn primary" id="wx-q-close-btn" type="button">关闭</button>`
        }
      </div>
    `;

    card.querySelector('.modal-close').addEventListener('click', close);
    const bodyEl = card.querySelector('#wx-q-modal-body');

    const updateSubmitState = () => {
      if (!isPending) return;
      const submitBtn = card.querySelector('#wx-q-submit-btn');
      if (!submitBtn) return;
      const allAnswered = draftAnswers.every(
        (a) => (a.selected && a.selected.length > 0) || (a.useCustom && a.customText.trim().length > 0),
      );
      submitBtn.disabled = !allAnswered;
    };

    const renderQuestionsBody = () => {
      bodyEl.innerHTML = '';
      questions.forEach((item, qIdx) => {
        const block = document.createElement('div');
        block.className = 'wx-q-item';

        const modeTag = item.isMultiSelect ? '多选' : '单选';
        const savedAns = !isPending && Array.isArray(q.answers) ? q.answers[qIdx] : null;
        const draft = draftAnswers[qIdx];

        const headHtml = `
          <div class="wx-q-item-head">
            <span class="wx-q-item-num">${qIdx + 1}.</span>
            <span class="wx-q-item-text">${escapeHtml(item.question)}</span>
            <span class="wx-q-item-type">${modeTag}</span>
          </div>
        `;
        block.innerHTML = headHtml;

        const optsWrap = document.createElement('div');
        optsWrap.className = 'wx-q-options';

        (item.options || []).forEach((rawOpt) => {
          const { clean, isRec } = parseOptDisplay(rawOpt);
          const isChecked = isPending
            ? draft.selected.includes(clean)
            : Boolean(
                savedAns &&
                  ((savedAns.selected || []).includes(clean) ||
                    (savedAns.selected || []).includes(rawOpt)),
              );

          const optBtn = document.createElement('button');
          optBtn.type = 'button';
          optBtn.className = `wx-q-option${isChecked ? ' selected' : ''}${!isPending ? ' readonly' : ''}`;
          optBtn.innerHTML = `
            <span class="wx-q-indicator ${item.isMultiSelect ? 'multi' : 'single'}${isChecked ? ' checked' : ''}"></span>
            <span class="wx-q-option-label">${escapeHtml(clean)}</span>
            ${isRec ? '<span class="wx-q-rec-badge">推荐</span>' : ''}
          `;
          if (isPending) {
            optBtn.addEventListener('click', () => {
              if (item.isMultiSelect) {
                const pos = draft.selected.indexOf(clean);
                if (pos >= 0) draft.selected.splice(pos, 1);
                else draft.selected.push(clean);
              } else {
                draft.selected = [clean];
                draft.useCustom = false;
              }
              renderQuestionsBody();
              updateSubmitState();
            });
          }
          optsWrap.appendChild(optBtn);
        });

        // "其他（自定义输入）" option
        const customChecked = isPending
          ? Boolean(draft.useCustom)
          : Boolean(savedAns && savedAns.customText);
        if (isPending || customChecked) {
          const customWrap = document.createElement('div');
          customWrap.className = `wx-q-option wx-q-custom-row${customChecked ? ' selected' : ''}${!isPending ? ' readonly' : ''}`;
          customWrap.innerHTML = `
            <span class="wx-q-indicator ${item.isMultiSelect ? 'multi' : 'single'}${customChecked ? ' checked' : ''}"></span>
            <span class="wx-q-option-label">其他</span>
            ${
              isPending
                ? `<input class="wx-q-custom-input" type="text" placeholder="输入自定义回答或补充说明…" value="${escapeHtml(draft.customText || '')}" />`
                : `<span class="wx-q-custom-readonly">${escapeHtml(savedAns?.customText || '')}</span>`
            }
          `;
          if (isPending) {
            const inputEl = customWrap.querySelector('.wx-q-custom-input');
            customWrap.addEventListener('click', (e) => {
              if (e.target === inputEl) return;
              if (item.isMultiSelect) {
                draft.useCustom = !draft.useCustom;
              } else {
                draft.selected = [];
                draft.useCustom = true;
              }
              renderQuestionsBody();
              updateSubmitState();
              if (draft.useCustom) {
                const nextInput = bodyEl.querySelectorAll('.wx-q-custom-input')[qIdx];
                if (nextInput) nextInput.focus();
              }
            });
            inputEl.addEventListener('focus', () => {
              if (!draft.useCustom) {
                if (!item.isMultiSelect) draft.selected = [];
                draft.useCustom = true;
                customWrap.classList.add('selected');
                customWrap.querySelector('.wx-q-indicator')?.classList.add('checked');
                if (!item.isMultiSelect) {
                  optsWrap.querySelectorAll('.wx-q-option:not(.wx-q-custom-row)').forEach((el) => {
                    el.classList.remove('selected');
                    el.querySelector('.wx-q-indicator')?.classList.remove('checked');
                  });
                }
                updateSubmitState();
              }
            });
            inputEl.addEventListener('input', () => {
              draft.customText = inputEl.value;
              if (inputEl.value.trim() && !draft.useCustom) {
                if (!item.isMultiSelect) draft.selected = [];
                draft.useCustom = true;
              }
              updateSubmitState();
            });
          }
          optsWrap.appendChild(customWrap);
        }

        block.appendChild(optsWrap);
        bodyEl.appendChild(block);
      });
    };

    renderQuestionsBody();
    updateSubmitState();

    if (isPending) {
      const cancelBtn = card.querySelector('#wx-q-cancel-btn');
      const skipBtn = card.querySelector('#wx-q-skip-btn');
      const submitBtn = card.querySelector('#wx-q-submit-btn');
      const errEl = card.querySelector('#wx-q-error');

      cancelBtn.addEventListener('click', close);

      const doSend = async (skipped) => {
        errEl.textContent = '';
        submitBtn.disabled = true;
        skipBtn.disabled = true;
        submitBtn.textContent = skipped ? '提交问卷' : '提交中…';
        try {
          const payloadAnswers = draftAnswers.map((a, idx) => ({
            questionIndex: idx,
            selected: [...(a.selected || [])],
            customText: a.useCustom ? (a.customText || '').trim() : '',
          }));
          await submitQuestionnaire({
            scope: ref.scope,
            messageId: ref.messageId,
            questionnaireId: q.id,
            answers: payloadAnswers,
            skipped,
          });
        } catch (err) {
          errEl.textContent = err?.message || '提交失败';
          skipBtn.disabled = false;
          submitBtn.textContent = '提交问卷';
          updateSubmitState();
        }
      };

      submitBtn.addEventListener('click', () => doSend(false));
      skipBtn.addEventListener('click', () => doSend(true));
    } else {
      card.querySelector('#wx-q-close-btn').addEventListener('click', close);
    }

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  if (uiState.modal === 'edit_announcement') {
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">群公告</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-hint">用于向群内所有 AI 介绍本项目背景、目录结构与核心约束（加载方式类似项目级 AGENTS.md，修改后立即对后续对话生效）。</div>
        <textarea id="announcement-textarea" class="modal-textarea" placeholder="在此输入项目介绍、技术栈、约定规范等（支持 Markdown）…"></textarea>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="cancel-ann-btn" type="button">取消</button>
        <button class="modal-btn primary" id="save-ann-btn" type="button">保存</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-ann-btn').addEventListener('click', close);
    const textarea = card.querySelector('#announcement-textarea');
    textarea.value = uiState.activeGroup.announcement || '';
    const saveBtn = card.querySelector('#save-ann-btn');
    const doSave = async () => {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        await saveAnnouncement(textarea.value);
      } catch {
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    };
    saveBtn.addEventListener('click', doSave);
    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        doSave();
      }
    });
    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    setTimeout(() => textarea.focus(), 0);
    return;
  }

  if (uiState.modal === 'free_mode_config') {
    const currentMax = Number(uiState.activeGroup.freeModeMaxRounds) || 6;
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">自由讨论模式配置</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-label">无人类插话最大接力轮数</div>
        <input id="freemode-max-rounds-input" class="modal-input" type="number" min="1" max="50" step="1" placeholder="输入 1～50 之间的整数" />
        <div class="modal-hint">开启自由讨论模式后，在无人类插话的情况下，AI 成员之间最多连续接力该轮数即自动暂停（范围 1～50，默认 6 轮）。</div>
        <div class="modal-error" id="freemode-config-error"></div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="reset-freemode-cfg-btn" type="button">恢复默认</button>
        <button class="modal-btn" id="cancel-freemode-cfg-btn" type="button">取消</button>
        <button class="modal-btn primary" id="save-freemode-cfg-btn" type="button">保存</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-freemode-cfg-btn').addEventListener('click', close);
    const numInput = card.querySelector('#freemode-max-rounds-input');
    const errEl = card.querySelector('#freemode-config-error');
    const saveBtn = card.querySelector('#save-freemode-cfg-btn');
    const resetBtn = card.querySelector('#reset-freemode-cfg-btn');
    numInput.value = String(currentMax);

    const doSave = async (val) => {
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        errEl.textContent = '请输入 1～50 之间的整数';
        numInput.focus();
        return;
      }
      errEl.textContent = '';
      saveBtn.disabled = true;
      resetBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        await saveFreeModeConfig(parsed);
      } catch (err) {
        errEl.textContent = err?.message || '保存失败';
        saveBtn.disabled = false;
        resetBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    };

    saveBtn.addEventListener('click', () => doSave(numInput.value.trim()));
    resetBtn.addEventListener('click', () => doSave(6));
    numInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        doSave(numInput.value.trim());
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    setTimeout(() => {
      numInput.focus();
      numInput.select();
    }, 0);
    return;
  }

  if (uiState.modal === 'edit_workspace') {
    const isDmScope = uiState.workspaceModalScope === 'dm';
    const currentWs = isDmScope
      ? uiState.activeDm?.activeSession?.workspaceDir || ''
      : uiState.activeGroup.workspaceDir || '';
    const title = isDmScope ? '设置当前私聊会话工作区' : '设置群聊工作区';
    const hint = isDmScope
      ? `指定后，当前私聊会话中的 Agent 将在该目录下读写文件与执行命令；留空则使用默认工作区（${uiState.defaultWorkspaceDir || '当前工作区'}）。`
      : `指定后，本群所有 Agent 均在该目录下工作；从本群头像进入的私聊也会自动继承此工作区。留空则使用默认工作区（${uiState.defaultWorkspaceDir || '当前工作区'}）。`;
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">${title}</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-hint">${escapeHtml(hint)}</div>
        <div class="modal-input-row">
          <input id="workspace-dir-input" class="modal-input" type="text" placeholder="输入本地文件夹路径，或点击右侧选择…" />
          <button class="modal-browse-btn" id="workspace-browse-btn" type="button">选择文件夹</button>
        </div>
        <div class="modal-error" id="workspace-error"></div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="clear-ws-btn" type="button">恢复默认</button>
        <button class="modal-btn" id="cancel-ws-btn" type="button">取消</button>
        <button class="modal-btn primary" id="save-ws-btn" type="button">保存</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-ws-btn').addEventListener('click', close);
    const wsInput = card.querySelector('#workspace-dir-input');
    const browseBtn = card.querySelector('#workspace-browse-btn');
    const errEl = card.querySelector('#workspace-error');
    const saveBtn = card.querySelector('#save-ws-btn');
    const clearBtn = card.querySelector('#clear-ws-btn');
    wsInput.value = currentWs;

    browseBtn.addEventListener('click', async () => {
      browseBtn.disabled = true;
      browseBtn.textContent = '选择中…';
      errEl.textContent = '';
      try {
        const picked = await pickFolder(wsInput.value.trim() || uiState.defaultWorkspaceDir);
        if (!picked.canceled && picked.path) {
          wsInput.value = picked.path;
        } else if (picked.error) {
          errEl.textContent = picked.error;
        }
      } catch (err) {
        errEl.textContent = err?.message || '打开文件夹选择器失败';
      } finally {
        browseBtn.disabled = false;
        browseBtn.textContent = '选择文件夹';
      }
    });

    const doSave = async (val) => {
      errEl.textContent = '';
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        await saveWorkspace(uiState.workspaceModalScope, val);
      } catch (err) {
        errEl.textContent = err?.message || '保存失败';
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    };

    saveBtn.addEventListener('click', () => doSave(wsInput.value.trim()));
    clearBtn.addEventListener('click', () => doSave(''));
    wsInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        doSave(wsInput.value.trim());
      }
    });

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    setTimeout(() => wsInput.focus(), 0);
    return;
  }

  if (uiState.modal === 'rename_group') {
    const targetGroup =
      uiState.groups.find((g) => g.id === uiState.renameGroupId) || uiState.activeGroup;
    const currentName = (targetGroup?.name || '').trim();
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">修改群名称</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-label">群聊名称</div>
        <input id="rename-group-name-input" class="modal-input" type="text" maxlength="80" placeholder="输入新的群聊名称" />
        <div class="modal-error" id="rename-group-error"></div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="cancel-rename-btn" type="button">取消</button>
        <button class="modal-btn primary" id="confirm-rename-btn" type="button">保存</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-rename-btn').addEventListener('click', close);
    const nameInput = card.querySelector('#rename-group-name-input');
    const errEl = card.querySelector('#rename-group-error');
    const confirmBtn = card.querySelector('#confirm-rename-btn');
    nameInput.value = currentName;

    const submit = async () => {
      const nextName = nameInput.value.trim();
      if (!nextName) {
        errEl.textContent = '群名称不能为空';
        nameInput.focus();
        return;
      }
      if (nextName === currentName) {
        close();
        return;
      }
      errEl.textContent = '';
      confirmBtn.disabled = true;
      confirmBtn.textContent = '保存中…';
      try {
        await renameGroup(targetGroup?.id || uiState.activeGroupId, nextName);
      } catch (err) {
        errEl.textContent = err?.message || '修改群名称失败';
        confirmBtn.disabled = false;
        confirmBtn.textContent = '保存';
      }
    };

    confirmBtn.addEventListener('click', submit);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    setTimeout(() => {
      nameInput.focus();
      nameInput.select();
    }, 0);
    return;
  }

  if (uiState.modal === 'create_group') {
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">新建群聊</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-label">群聊名称</div>
        <input id="new-group-name-input" class="modal-input" type="text" placeholder="输入群聊名称（留空则自动命名）" />
        <div class="modal-label">工作区目录（选填，留空使用默认工作区）</div>
        <div class="modal-input-row">
          <input id="new-group-ws-input" class="modal-input" type="text" placeholder="例如：D:\\projects\\my-app" />
          <button class="modal-browse-btn" id="new-group-ws-browse" type="button">选择</button>
        </div>
        <div class="modal-error" id="create-group-error"></div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="cancel-create-btn" type="button">取消</button>
        <button class="modal-btn primary" id="confirm-create-btn" type="button">创建</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-create-btn').addEventListener('click', close);
    const nameInput = card.querySelector('#new-group-name-input');
    const wsInput = card.querySelector('#new-group-ws-input');
    const browseBtn = card.querySelector('#new-group-ws-browse');
    const errEl = card.querySelector('#create-group-error');
    const confirmBtn = card.querySelector('#confirm-create-btn');

    browseBtn.addEventListener('click', async () => {
      browseBtn.disabled = true;
      browseBtn.textContent = '…';
      try {
        const picked = await pickFolder(wsInput.value.trim() || uiState.defaultWorkspaceDir);
        if (!picked.canceled && picked.path) {
          wsInput.value = picked.path;
        }
      } finally {
        browseBtn.disabled = false;
        browseBtn.textContent = '选择';
      }
    });

    const submit = async () => {
      errEl.textContent = '';
      confirmBtn.disabled = true;
      try {
        await createGroup(nameInput.value.trim(), wsInput.value.trim());
      } catch (err) {
        errEl.textContent = err?.message || '创建失败';
        confirmBtn.disabled = false;
      }
    };
    confirmBtn.addEventListener('click', submit);
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    wsInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    setTimeout(() => nameInput.focus(), 0);
    return;
  }

  if (uiState.modal === 'upload_file') {
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">上传群文件</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="modal-label">选择文件（最大 5 MB）</div>
        <input id="upload-file-input" class="modal-input" type="file" />
        <div class="modal-label">文件概要（选填，AI 会先看到概要再按需读取）</div>
        <input id="upload-summary-input" class="modal-input" type="text" placeholder="例如：本次作业题目与评分细则（留空自动提取）" />
        <div class="modal-error" id="upload-error"></div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn" id="cancel-upload-btn" type="button">取消</button>
        <button class="modal-btn primary" id="confirm-upload-btn" type="button" disabled>上传</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#cancel-upload-btn').addEventListener('click', close);

    const fileInput = card.querySelector('#upload-file-input');
    const summaryInput = card.querySelector('#upload-summary-input');
    const errEl = card.querySelector('#upload-error');
    const confirmBtn = card.querySelector('#confirm-upload-btn');

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      errEl.textContent = '';
      if (!file) {
        confirmBtn.disabled = true;
        return;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        errEl.textContent = `文件过大（${formatBytes(file.size)}），上限为 5 MB。`;
        confirmBtn.disabled = true;
        return;
      }
      confirmBtn.disabled = false;
    });

    confirmBtn.addEventListener('click', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      confirmBtn.disabled = true;
      confirmBtn.textContent = '上传中…';
      try {
        await uploadGroupFile(file, summaryInput.value.trim());
      } catch (err) {
        errEl.textContent = err?.message || '上传失败';
        confirmBtn.disabled = false;
        confirmBtn.textContent = '上传';
      }
    });

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  if (uiState.modal === 'preview_pending_image') {
    const item = uiState.previewPendingImage;
    if (!item || !item.previewDataUrl) {
      close();
      return;
    }
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">${escapeHtml(item.fileName || '图片预览')}</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="preview-meta">
          <div><strong>待发送图片</strong> · ${escapeHtml(formatBytes(item.size))}</div>
        </div>
        <img class="preview-img" src="${item.previewDataUrl}" alt="${escapeHtml(item.fileName || '图片')}" />
      </div>
      <div class="modal-footer">
        <button class="modal-btn danger" id="pending-img-remove-btn" type="button">移除图片</button>
        <button class="modal-btn primary" id="pending-img-close-btn" type="button">关闭</button>
      </div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    card.querySelector('#pending-img-close-btn').addEventListener('click', close);
    card.querySelector('#pending-img-remove-btn').addEventListener('click', () => {
      uiState.pendingAttachments = uiState.pendingAttachments.filter((a) => a.id !== item.id);
      renderComposerAttachments();
      syncSendButtonState();
      close();
    });
    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  if (uiState.modal === 'preview_file') {
    const f = uiState.previewFile;
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">${escapeHtml(f ? f.name : '文件预览')}</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body" id="preview-body"></div>
      ${
        f && !uiState.previewLoading && !uiState.previewError
          ? `<div class="modal-footer">
              <button class="modal-btn" id="preview-reveal-btn" type="button">在资源管理器中打开</button>
              <button class="modal-btn primary" id="preview-close-btn" type="button">关闭</button>
            </div>`
          : ''
      }
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    const closeBtn = card.querySelector('#preview-close-btn');
    if (closeBtn) closeBtn.addEventListener('click', close);
    const revealBtn = card.querySelector('#preview-reveal-btn');
    if (revealBtn) {
      revealBtn.addEventListener('click', () => {
        revealFile(uiState.previewFileScope, uiState.previewFileId || f.id, false);
      });
    }
    const body = card.querySelector('#preview-body');

    if (uiState.previewLoading) {
      body.innerHTML = `<div class="modal-empty">加载中…</div>`;
    } else if (uiState.previewError) {
      body.innerHTML = `<div class="modal-empty">${escapeHtml(uiState.previewError)}</div>`;
    } else if (f) {
      const summaryBlockHtml = uiState.editingFileSummary
        ? `
          <div class="preview-summary-editor">
            <div><strong>编辑概要：</strong></div>
            <textarea id="preview-summary-input" class="preview-summary-textarea" placeholder="输入简短的文件概要（AI 会先看到此概要再按需读取文件内容）…"></textarea>
            <div class="modal-error" id="preview-summary-error"></div>
            <div class="preview-summary-actions">
              <button class="preview-mini-btn" id="cancel-summary-btn" type="button">取消</button>
              <button class="preview-mini-btn primary" id="save-summary-btn" type="button">保存</button>
            </div>
          </div>
        `
        : `
          <div class="preview-summary-row">
            <div class="preview-summary-text"><strong>概要：</strong>${escapeHtml(f.summary || '无')}</div>
            <button class="preview-edit-link" id="edit-summary-btn" type="button">编辑</button>
          </div>
        `;
      const metaHtml = `
        <div class="preview-meta">
          ${summaryBlockHtml}
          <div><strong>来源：</strong>${escapeHtml(f.uploader || 'AI')} · ${escapeHtml(formatBytes(f.size))}</div>
          ${f.path ? `<div class="preview-path"><strong>路径：</strong>${escapeHtml(f.path)}</div>` : ''}
        </div>
      `;
      if (f.kind === 'text') {
        body.innerHTML = `${metaHtml}<div class="preview-markdown">${formatMessageHtml(f.text || '')}</div>`;
      } else if (f.kind === 'image' && f.imageDataUrl) {
        body.innerHTML = `${metaHtml}<img class="preview-img" src="${f.imageDataUrl}" alt="${escapeHtml(f.name)}" />`;
      } else {
        body.innerHTML = `${metaHtml}<div class="modal-empty">暂不支持直接预览此二进制格式。<br/>本地路径：<code>${escapeHtml(f.path || '')}</code></div>`;
      }

      if (uiState.editingFileSummary) {
        const summaryTextarea = body.querySelector('#preview-summary-input');
        const saveBtn = body.querySelector('#save-summary-btn');
        const cancelBtn = body.querySelector('#cancel-summary-btn');
        const errEl = body.querySelector('#preview-summary-error');
        summaryTextarea.value = f.summary || '';

        cancelBtn.addEventListener('click', () => {
          uiState.editingFileSummary = false;
          renderModal();
        });
        const doSave = async () => {
          errEl.textContent = '';
          saveBtn.disabled = true;
          saveBtn.textContent = '保存中…';
          try {
            await saveFileSummary(
              uiState.previewFileScope,
              uiState.previewFileId || f.id,
              summaryTextarea.value.trim(),
            );
          } catch (err) {
            errEl.textContent = err?.message || '保存失败';
            saveBtn.disabled = false;
            saveBtn.textContent = '保存';
          }
        };
        saveBtn.addEventListener('click', doSave);
        summaryTextarea.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            uiState.editingFileSummary = false;
            renderModal();
          } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            doSave();
          }
        });
        setTimeout(() => {
          summaryTextarea.focus();
          summaryTextarea.setSelectionRange(summaryTextarea.value.length, summaryTextarea.value.length);
        }, 0);
      } else {
        const editBtn = body.querySelector('#edit-summary-btn');
        if (editBtn) {
          editBtn.addEventListener('click', () => {
            uiState.editingFileSummary = true;
            renderModal();
          });
        }
      }
    }

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  if (uiState.modal === 'agent_card') {
    const agentName = uiState.cardAgentName;
    const isDmView = uiState.activeChatType === 'dm';
    const availMatch = uiState.availableAgents.find((a) => a.name === agentName);
    const groupMatch = uiState.activeGroup.members.find((m) => m.name === agentName);
    const dmMatch =
      uiState.activeDm && uiState.activeDm.agentName === agentName ? uiState.activeDm : null;
    const member = groupMatch ||
      availMatch ||
      (dmMatch
        ? {
            name: dmMatch.agentName,
            description: dmMatch.description,
            avatarText: dmMatch.avatarText,
            avatarColor: dmMatch.avatarColor,
            source: dmMatch.source,
            filePath: dmMatch.filePath,
            isAdmin: false,
          }
        : {
            name: agentName,
            description: '',
            avatarText: agentName.slice(0, 2).toUpperCase(),
            avatarColor: '#2563EB',
            source: 'global',
            filePath: '',
            isAdmin: false,
          });
    const agentFilePath = member.filePath || availMatch?.filePath || dmMatch?.filePath || '';
    const isAdmin = Boolean(!isDmView && member.isAdmin);
    const canConfigureModel = isDmView ? Boolean(uiState.activeDm?.activeSession) : Boolean(groupMatch);
    const rawCurrentModel = isDmView
      ? uiState.activeDm?.activeSession?.model || ''
      : groupMatch?.model || '';
    const currentModel = rawCurrentModel === '加载模型列表中…' ? '' : rawCurrentModel;
    const currentEffort = isDmView
      ? uiState.activeDm?.activeSession?.effort || ''
      : groupMatch?.effort || '';

    const selectedFamily = uiState.availableModels.find((m) => m.id === currentModel);
    const effortChoices =
      selectedFamily && Array.isArray(selectedFamily.efforts) && selectedFamily.efforts.length > 0
        ? selectedFamily.efforts
        : uiState.defaultEfforts;

    const modelOptionsHtml = [
      `<option value=""${currentModel === '' ? ' selected' : ''}>默认（跟随 DSH 配置）</option>`,
      ...uiState.availableModels.map(
        (m) =>
          `<option value="${escapeHtml(m.id)}"${currentModel === m.id ? ' selected' : ''}>${escapeHtml(m.label)}</option>`,
      ),
      ...(currentModel && !selectedFamily
        ? [`<option value="${escapeHtml(currentModel)}" selected>${escapeHtml(currentModel)}</option>`]
        : []),
    ].join('');

    const effortOptionsHtml = [
      `<option value=""${currentEffort === '' ? ' selected' : ''}>${EFFORT_LABELS['']}</option>`,
      ...effortChoices.map(
        (ef) =>
          `<option value="${escapeHtml(ef)}"${currentEffort === ef ? ' selected' : ''}>${escapeHtml(EFFORT_LABELS[ef] || ef)}</option>`,
      ),
      ...(currentEffort && !effortChoices.includes(currentEffort)
        ? [
            `<option value="${escapeHtml(currentEffort)}" selected>${escapeHtml(EFFORT_LABELS[currentEffort] || currentEffort)}</option>`,
          ]
        : []),
    ].join('');

    const modelsUpdatedText = uiState.availableModels.length > 0
      ? (uiState.modelsUpdatedAt
          ? `已沿用上次缓存的模型列表（${formatModelsUpdatedAt(uiState.modelsUpdatedAt)}）`
          : '已沿用上次缓存的模型列表')
      : '尚未缓存模型列表，请点击「刷新」拉取';

    const modelConfigHtml = canConfigureModel
      ? `
        <div class="wx-card-config">
          <div class="wx-card-config-row">
            <label class="wx-card-config-label" for="card-model-select">模型</label>
            <select id="card-model-select" class="wx-card-select"${uiState.modelsLoading ? ' disabled' : ''}>
              ${modelOptionsHtml}
            </select>
            <button id="card-model-refresh-btn" class="wx-card-refresh-btn" type="button" title="从 DeepSeek Harness 拉取最新模型列表"${uiState.modelsLoading ? ' disabled' : ''}>${uiState.modelsLoading ? '刷新中…' : '刷新'}</button>
          </div>
          <div class="wx-card-config-row">
            <label class="wx-card-config-label" for="card-effort-select">思考强度</label>
            <select id="card-effort-select" class="wx-card-select"${uiState.modelsLoading ? ' disabled' : ''}>
              ${effortOptionsHtml}
            </select>
          </div>
          <div class="wx-card-config-meta">
            <span class="wx-card-config-hint">${escapeHtml(modelsUpdatedText)}</span>
            ${uiState.cardSavedMsg ? `<span class="wx-card-config-status">${escapeHtml(uiState.cardSavedMsg)}</span>` : ''}
          </div>
        </div>
      `
      : '';

    const cardAv = resolveContactAvatar(member.name, member.avatarText, member.avatarColor);
    const hasCustomAvatar = Boolean(uiState.agentAvatars?.[member.name]);
    const hasCustomImage = Boolean(cardAv.avatarImageUrl);
    const swatchesHtml = (uiState.avatarColors || [])
      .map(
        (c) =>
          `<button class="wx-color-swatch${cardAv.avatarColor.toLowerCase() === c.toLowerCase() ? ' active' : ''}" type="button" data-color="${escapeHtml(c)}" style="background:${escapeHtml(c)}" title="${escapeHtml(c)}"></button>`,
      )
      .join('');
    const avatarEditorHtml = uiState.editingAvatar
      ? `
        <div class="wx-avatar-editor">
          <div class="wx-avatar-editor-actions">
            <button class="wx-avatar-editor-btn primary" id="card-avatar-upload-btn" type="button"${uiState.avatarSaving ? ' disabled' : ''}>${uiState.avatarSaving ? '保存中…' : '上传图片'}</button>
            ${hasCustomImage ? `<button class="wx-avatar-editor-btn" id="card-avatar-clear-img-btn" type="button"${uiState.avatarSaving ? ' disabled' : ''}>移除图片</button>` : ''}
            ${hasCustomAvatar ? `<button class="wx-avatar-editor-btn danger" id="card-avatar-reset-btn" type="button"${uiState.avatarSaving ? ' disabled' : ''}>恢复默认</button>` : ''}
            <input id="card-avatar-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp" style="display:none" />
          </div>
          <div class="wx-avatar-text-row">
            <label class="wx-card-config-label" for="card-avatar-text-input" style="flex:0 0 auto;">文字头像</label>
            <input id="card-avatar-text-input" class="wx-avatar-text-input" type="text" maxlength="2" value="${escapeHtml(cardAv.avatarText)}" placeholder="1-2字" />
            <button class="wx-avatar-editor-btn" id="card-avatar-text-save-btn" type="button"${uiState.avatarSaving ? ' disabled' : ''}>应用文字</button>
          </div>
          <div class="wx-color-swatches">
            ${swatchesHtml}
            <input id="card-avatar-color-picker" class="wx-color-picker" type="color" value="${escapeHtml(/^#[0-9a-fA-F]{6}$/.test(cardAv.avatarColor) ? cardAv.avatarColor : '#2563EB')}" title="自定义底色" />
          </div>
        </div>
      `
      : '';

    const gearSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`;

    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">成员名片</span>
        <div class="modal-header-actions">
          ${
            agentFilePath
              ? `<button class="modal-gear-btn" id="card-settings-btn" type="button" title="打开角色配置文件：${escapeHtml(agentFilePath)}">${gearSvg}</button>`
              : ''
          }
          <button class="modal-close" type="button">&times;</button>
        </div>
      </div>
      <div class="modal-body">
        <div class="wx-card-profile">
          <button class="wx-card-avatar${uiState.editingAvatar ? ' editing' : ''}" id="card-avatar-btn" type="button" title="点击修改头像" style="background:${escapeHtml(cardAv.avatarColor)}">
            ${renderAvatarContent(cardAv)}
            <span class="wx-card-avatar-mask">更换</span>
          </button>
          <div class="wx-card-meta">
            <div class="wx-card-name">
              <span>${escapeHtml(member.name)}</span>
              ${isAdmin ? '<span class="wx-admin-tag">管理员</span>' : ''}
              <span class="agent-source-tag">${escapeHtml(member.source || 'global')}</span>
            </div>
            <div class="wx-card-desc">${escapeHtml(member.description || '无描述')}</div>
            <button class="wx-avatar-edit-link" id="card-avatar-toggle-link" type="button">${uiState.editingAvatar ? '收起头像设置' : '更换头像'}</button>
          </div>
        </div>
        ${avatarEditorHtml}
        ${modelConfigHtml}
        ${
          !isDmView
            ? `<div class="wx-card-note">
                从当前群聊「${escapeHtml(uiState.activeGroup.name)}」进入私聊时，将自动在上下文灌注本群的历史聊天记录与群公告${uiState.activeGroup.workspaceDir ? '，并自动继承本群工作区' : ''}（不灌注群聊规范）。
              </div>`
            : ''
        }
        <div class="modal-error" id="card-error">${escapeHtml(uiState.cardErrorMsg || '')}</div>
      </div>
      ${
        !isDmView
          ? `<div class="modal-footer">
              <button class="modal-btn primary" id="card-dm-btn" type="button">发消息（进入私聊）</button>
            </div>`
          : `<div class="modal-footer">
              <button class="modal-btn primary" id="card-close-btn" type="button">关闭</button>
            </div>`
      }
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    const toggleAvatarEditor = () => {
      uiState.editingAvatar = !uiState.editingAvatar;
      renderModal();
    };
    const avatarBtn = card.querySelector('#card-avatar-btn');
    if (avatarBtn) avatarBtn.addEventListener('click', toggleAvatarEditor);
    const avatarToggleLink = card.querySelector('#card-avatar-toggle-link');
    if (avatarToggleLink) avatarToggleLink.addEventListener('click', toggleAvatarEditor);

    const avatarUploadBtn = card.querySelector('#card-avatar-upload-btn');
    const avatarFileInput = card.querySelector('#card-avatar-file-input');
    if (avatarUploadBtn && avatarFileInput) {
      avatarUploadBtn.addEventListener('click', () => {
        avatarFileInput.value = '';
        avatarFileInput.click();
      });
      avatarFileInput.addEventListener('change', async () => {
        const file = avatarFileInput.files?.[0];
        if (!file) return;
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          const { imageBase64, imageExt } = await cropImageToAvatar(file);
          await saveAgentAvatar(member.name, { imageBase64, imageExt });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '上传头像失败';
        }
      });
    }

    const avatarClearImgBtn = card.querySelector('#card-avatar-clear-img-btn');
    if (avatarClearImgBtn) {
      avatarClearImgBtn.addEventListener('click', async () => {
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await saveAgentAvatar(member.name, { clearImage: true });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '移除图片失败';
        }
      });
    }

    const avatarResetBtn = card.querySelector('#card-avatar-reset-btn');
    if (avatarResetBtn) {
      avatarResetBtn.addEventListener('click', async () => {
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await saveAgentAvatar(member.name, { reset: true });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '恢复默认失败';
        }
      });
    }

    const avatarTextInput = card.querySelector('#card-avatar-text-input');
    const avatarTextSaveBtn = card.querySelector('#card-avatar-text-save-btn');
    if (avatarTextInput && avatarTextSaveBtn) {
      const saveText = async () => {
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await saveAgentAvatar(member.name, {
            avatarText: avatarTextInput.value.trim().slice(0, 2),
          });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '保存文字头像失败';
        }
      };
      avatarTextSaveBtn.addEventListener('click', saveText);
      avatarTextInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveText();
        }
      });
    }

    card.querySelectorAll('.wx-color-swatch').forEach((swatch) => {
      swatch.addEventListener('click', async () => {
        const color = swatch.getAttribute('data-color');
        if (!color) return;
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await saveAgentAvatar(member.name, { avatarColor: color });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '保存底色失败';
        }
      });
    });

    const colorPicker = card.querySelector('#card-avatar-color-picker');
    if (colorPicker) {
      colorPicker.addEventListener('change', async () => {
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await saveAgentAvatar(member.name, { avatarColor: colorPicker.value });
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '保存底色失败';
        }
      });
    }
    const modelSel = card.querySelector('#card-model-select');
    const effortSel = card.querySelector('#card-effort-select');
    const refreshModelsBtn = card.querySelector('#card-model-refresh-btn');
    if (refreshModelsBtn) {
      refreshModelsBtn.addEventListener('click', () => {
        refreshModelsList();
      });
    }
    if (modelSel && effortSel) {
      const onConfigChange = async (changedModel) => {
        if (uiState.modelsLoading) return;
        uiState.cardErrorMsg = '';
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        const rawNextModel = modelSel.value;
        const nextModel = rawNextModel === '加载模型列表中…' ? '' : rawNextModel;
        let nextEffort = effortSel.value;
        if (changedModel && nextModel) {
          const fam = uiState.availableModels.find((m) => m.id === nextModel);
          if (fam && fam.efforts.length > 0 && nextEffort && !fam.efforts.includes(nextEffort)) {
            nextEffort = '';
          }
        }
        try {
          await saveAgentModelConfig(isDmView ? 'dm' : 'group', member.name, nextModel, nextEffort);
        } catch (err) {
          uiState.cardErrorMsg = err?.message || '保存失败';
          if (errEl) errEl.textContent = uiState.cardErrorMsg;
        }
      };
      modelSel.addEventListener('change', () => onConfigChange(true));
      effortSel.addEventListener('change', () => onConfigChange(false));
    }
    const gearBtn = card.querySelector('#card-settings-btn');
    if (gearBtn) {
      gearBtn.addEventListener('click', async () => {
        const errEl = card.querySelector('#card-error');
        if (errEl) errEl.textContent = '';
        try {
          await openAgentConfigFile(member.name, agentFilePath);
        } catch (err) {
          if (errEl) errEl.textContent = err?.message || '打开配置文件失败';
        }
      });
    }
    const dmBtn = card.querySelector('#card-dm-btn');
    if (dmBtn) {
      dmBtn.addEventListener('click', async () => {
        await openDmFromGroup(uiState.activeGroupId, member.name);
      });
    }
    const closeFooterBtn = card.querySelector('#card-close-btn');
    if (closeFooterBtn) {
      closeFooterBtn.addEventListener('click', close);
    }
    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  if (uiState.modal === 'add_friend') {
    card.innerHTML = `
      <div class="modal-header">
        <span class="modal-title">添加好友（私聊）</span>
        <button class="modal-close" type="button">&times;</button>
      </div>
      <div class="modal-body" id="modal-friend-list"></div>
    `;
    card.querySelector('.modal-close').addEventListener('click', close);
    const body = card.querySelector('#modal-friend-list');
    if (uiState.availableAgents.length === 0) {
      body.innerHTML = `
        <div class="modal-empty">
          暂未发现 Custom Agent。<br/>
          请先在以下目录创建角色 <code>.md</code> 或 <code>.toml</code> 文件：
          <br/><code>${escapeHtml(uiState.agentsDir || '~/.dsh/agents')}</code>
        </div>
      `;
    } else {
      const hint = document.createElement('div');
      hint.className = 'modal-hint';
      hint.textContent = '直接添加好友开启的私聊为独立对话，不会灌注群聊规范提示词。';
      body.appendChild(hint);

      for (const agent of uiState.availableAgents) {
        const av = resolveContactAvatar(agent.name, agent.avatarText, agent.avatarColor);
        const row = document.createElement('div');
        row.className = 'agent-option';
        row.innerHTML = `
          <div class="wx-avatar" style="background:${escapeHtml(av.avatarColor)}">${renderAvatarContent(av)}</div>
          <div class="agent-option-info">
            <div class="agent-option-name">
              <span>${escapeHtml(agent.name)}</span>
              <span class="agent-source-tag">${escapeHtml(agent.source)}</span>
            </div>
            <div class="agent-option-desc">${escapeHtml(agent.description || '无描述')}</div>
          </div>
          <div class="agent-action-group">
            <button class="agent-action-btn ${agent.isFriend ? 'admin-on' : 'add'}" type="button">
              ${agent.isFriend ? '发消息' : '添加好友'}
            </button>
          </div>
        `;
        row.querySelector('.agent-action-btn').addEventListener('click', async () => {
          await addFriend(agent.name);
        });
        body.appendChild(row);
      }
    }

    backdrop.appendChild(card);
    modalRoot.innerHTML = '';
    modalRoot.appendChild(backdrop);
    return;
  }

  // Default: invite modal
  card.innerHTML = `
    <div class="modal-header">
      <span class="modal-title">拉 Custom Agent 入群</span>
      <button class="modal-close" type="button">&times;</button>
    </div>
    <div class="modal-body" id="modal-agent-list"></div>
  `;
  card.querySelector('.modal-close').addEventListener('click', close);

  const body = card.querySelector('#modal-agent-list');
  if (uiState.availableAgents.length === 0) {
    body.innerHTML = `
      <div class="modal-empty">
        暂未发现 Custom Agent。<br/>
        请先在以下目录创建角色 <code>.md</code> 或 <code>.toml</code> 文件：
        <br/><code>${escapeHtml(uiState.agentsDir || '~/.dsh/agents')}</code>
      </div>
    `;
  } else {
    for (const agent of uiState.availableAgents) {
      const memberObj = uiState.activeGroup.members.find((m) => m.name === agent.name);
      const isAdmin = Boolean(memberObj?.isAdmin);
      const av = resolveContactAvatar(agent.name, agent.avatarText, agent.avatarColor);
      const row = document.createElement('div');
      row.className = 'agent-option';
      row.innerHTML = `
        <div class="wx-avatar" style="background:${escapeHtml(av.avatarColor)}">${renderAvatarContent(av)}</div>
        <div class="agent-option-info">
          <div class="agent-option-name">
            <span>${escapeHtml(agent.name)}</span>
            ${isAdmin ? '<span class="wx-admin-tag">管理员</span>' : ''}
            <span class="agent-source-tag">${escapeHtml(agent.source)}</span>
          </div>
          <div class="agent-option-desc">${escapeHtml(agent.description || '无描述')}</div>
        </div>
        <div class="agent-action-group">
          ${
            agent.inGroup
              ? `<button class="agent-action-btn ${isAdmin ? 'admin-on' : 'admin-off'}" data-role="toggle-admin" type="button">${isAdmin ? '取消管理' : '设管理员'}</button>`
              : ''
          }
          <button class="agent-action-btn ${agent.inGroup ? 'added' : 'add'}" data-role="toggle-member" type="button">
            ${agent.inGroup ? '移出' : '拉入'}
          </button>
        </div>
      `;
      const adminBtn = row.querySelector('[data-role="toggle-admin"]');
      if (adminBtn) {
        adminBtn.addEventListener('click', async () => {
          await setMemberAdmin(agent.name, !isAdmin);
        });
      }
      row.querySelector('[data-role="toggle-member"]').addEventListener('click', async () => {
        if (agent.inGroup) {
          await removeAgent(agent.name);
        } else {
          await inviteAgent(agent.name);
        }
      });
      body.appendChild(row);
    }
  }

  backdrop.appendChild(card);
  modalRoot.innerHTML = '';
  modalRoot.appendChild(backdrop);
}

function render() {
  mountShell();
  renderLeftPane();
  renderTopbar();
  renderRightSidebar();
  renderMessages();
  renderPermissionBar();
  renderFreeModeBar();
  renderTypingBar();
  const isEditingInModal =
    (uiState.modal === 'preview_file' && uiState.editingFileSummary) ||
    uiState.modal === 'preview_pending_image' ||
    uiState.modal === 'agent_card' ||
    uiState.modal === 'edit_announcement' ||
    uiState.modal === 'edit_workspace' ||
    uiState.modal === 'free_mode_config' ||
    uiState.modal === 'rename_group' ||
    uiState.modal === 'questionnaire' ||
    uiState.modal === 'create_group' ||
    uiState.modal === 'upload_file';
  const modalRoot = document.getElementById('modal-root');
  if (!isEditingInModal || !modalRoot || modalRoot.childElementCount === 0) {
    renderModal();
  }
  syncSendButtonState();
}

// Register handlers BEFORE connect() per MCP Apps spec
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    updateState(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function init() {
  render();
  await app.connect();
  applyThemeContext(app.getHostContext());
  await refreshState();
}

init();

/*
 * Authentication gate, multi-dashboard sidebar drawer, and superadmin user
 * permission management shell.
 *
 * Loaded synchronously BEFORE the compiled React bundle so every initial
 * fetch() and WebSocket() automatically carries the Bearer token and active
 * sheet_id query parameter.
 */
(() => {
  'use strict'

  const ACCESS_KEY = 'welding_access_token'
  const REFRESH_KEY = 'welding_refresh_token'
  const SCREEN_KEY = 'welding_active_screen_id'
  const LOGIN_URL = '/login.html'
  const LONG_PRESS_MS = 650

  const accessToken = localStorage.getItem(ACCESS_KEY) || ''
  if (!accessToken) {
    window.location.replace(LOGIN_URL)
    return
  }

  const initialParams = new URLSearchParams(window.location.search)
  const urlScreen = initialParams.get('screen')
  const shouldOpenSettings = initialParams.get('openSettings') === '1'
  let activeScreenId = ''
  if (urlScreen && /^\d+$/.test(urlScreen)) {
    activeScreenId = urlScreen
    localStorage.setItem(SCREEN_KEY, activeScreenId)
  }

  const SCREEN_SCOPED_PREFIXES = [
    '/api/dashboard',
    '/api/pipelines',
    '/api/pipeline/',
    '/api/ndt/ng',
    '/api/latest/',
    '/api/quality-analysis',
    '/api/heat-treatment-analysis',
    '/api/pipeline-quality-daily',
    '/api/export/pipelines',
    '/api/tencent/',
  ]

  const nativeFetch = window.fetch.bind(window)
  const NativeWebSocket = window.WebSocket

  const shellState = {
    user: null,
    screens: [],
    allUsers: [],
    hydrated: false,
    drawerOpen: false,
    settingsTab: 'config',
    editingUserId: null,
    userFormOpen: false,
    userFormMode: 'create',
    userMsg: { type: '', text: '' },
    openSettingsDone: false,
  }

  let refreshPromise = null

  function getToken() {
    return localStorage.getItem(ACCESS_KEY) || ''
  }

  function clearSessionAndRedirect() {
    localStorage.removeItem(ACCESS_KEY)
    localStorage.removeItem(REFRESH_KEY)
    window.location.replace(LOGIN_URL)
  }

  async function refreshAccessToken() {
    if (refreshPromise) return refreshPromise
    const refreshToken = localStorage.getItem(REFRESH_KEY) || ''
    if (!refreshToken) return null
    refreshPromise = nativeFetch('/api/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    })
      .then(async (res) => {
        if (!res.ok) return null
        const data = await res.json().catch(() => null)
        if (!data?.access_token) return null
        localStorage.setItem(ACCESS_KEY, data.access_token)
        if (data.refresh_token) localStorage.setItem(REFRESH_KEY, data.refresh_token)
        return data.access_token
      })
      .catch(() => null)
      .finally(() => {
        refreshPromise = null
      })
    return refreshPromise
  }

  function resolveSameOriginUrl(input) {
    const raw = typeof input === 'string' ? input : input?.url || ''
    if (!raw) return null
    try {
      const parsed = new URL(raw, window.location.origin)
      if (parsed.origin !== window.location.origin) return null
      return parsed
    } catch {
      return null
    }
  }

  function isScreenScopedPath(pathname) {
    return SCREEN_SCOPED_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(prefix),
    )
  }

  function rewriteApiUrl(parsed) {
    if (
      activeScreenId &&
      isScreenScopedPath(parsed.pathname) &&
      !parsed.searchParams.has('sheet_id')
    ) {
      parsed.searchParams.set('sheet_id', activeScreenId)
    }
    return parsed.toString()
  }

  function buildAuthHeaders(existing, token) {
    const headers = new Headers(existing || undefined)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return headers
  }

  let handlingForbidden = false
  async function handleScreenForbidden() {
    if (handlingForbidden || !shellState.hydrated) return
    handlingForbidden = true
    try {
      const res = await nativeFetch('/api/screens', {
        headers: buildAuthHeaders(null, getToken()),
      })
      if (!res.ok) return
      const screens = await res.json()
      shellState.screens = Array.isArray(screens) ? screens : []
      if (shellState.screens.length > 0) {
        const nextId = String(shellState.screens[0].id)
        if (nextId !== activeScreenId) {
          localStorage.setItem(SCREEN_KEY, nextId)
          window.location.replace(`/?screen=${encodeURIComponent(nextId)}`)
          return
        }
      } else {
        activeScreenId = ''
        localStorage.removeItem(SCREEN_KEY)
        renderEmptyState()
      }
    } catch {
      // ignore
    } finally {
      handlingForbidden = false
    }
  }

  window.fetch = async (input, init = {}) => {
    const parsed = resolveSameOriginUrl(input)
    if (!parsed || !parsed.pathname.startsWith('/api/')) {
      return nativeFetch(input, init)
    }
    if (parsed.pathname === '/api/login' || parsed.pathname === '/api/refresh') {
      return nativeFetch(input, init)
    }

    const nextUrl = rewriteApiUrl(parsed)
    const token = getToken()
    const nextInit = {
      ...init,
      headers: buildAuthHeaders(
        init.headers || (input instanceof Request ? input.headers : undefined),
        token,
      ),
    }

    let response = await nativeFetch(nextUrl, nextInit)
    if (response.status === 401) {
      const refreshed = await refreshAccessToken()
      if (!refreshed) {
        clearSessionAndRedirect()
        return response
      }
      const retryInit = {
        ...init,
        headers: buildAuthHeaders(
          init.headers || (input instanceof Request ? input.headers : undefined),
          refreshed,
        ),
      }
      response = await nativeFetch(nextUrl, retryInit)
      if (response.status === 401) {
        clearSessionAndRedirect()
        return response
      }
    }

    if (response.status === 403 && isScreenScopedPath(parsed.pathname)) {
      void handleScreenForbidden()
    }
    return response
  }

  class PatchedWebSocket extends NativeWebSocket {
    constructor(url, protocols) {
      let targetUrl = url
      try {
        const parsed = new URL(url, window.location.origin)
        if (parsed.pathname === '/ws/dashboard') {
          if (activeScreenId && !parsed.searchParams.has('sheet_id')) {
            parsed.searchParams.set('sheet_id', activeScreenId)
          }
          const tok = getToken()
          if (tok && !parsed.searchParams.has('token')) {
            parsed.searchParams.set('token', tok)
          }
          targetUrl = parsed.toString()
        }
      } catch {
        // keep raw url
      }
      if (protocols !== undefined) {
        super(targetUrl, protocols)
      } else {
        super(targetUrl)
      }
    }
  }
  window.WebSocket = PatchedWebSocket

  function switchScreen(screenId, options = {}) {
    const idStr = String(screenId || '')
    if (!idStr) return
    localStorage.setItem(SCREEN_KEY, idStr)
    closeDrawer()
    const suffix = options.openSettings ? '&openSettings=1' : ''
    window.location.href = `/?screen=${encodeURIComponent(idStr)}${suffix}`
  }

  function logout() {
    clearSessionAndRedirect()
  }

  window.__weldingAuth = {
    getToken,
    getActiveScreenId: () => activeScreenId,
    getUser: () => shellState.user,
    getScreens: () => shellState.screens,
    switchScreen,
    logout,
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function isSuperadmin() {
    return Boolean(shellState.user?.is_superadmin)
  }

  function getActiveScreen() {
    return shellState.screens.find((s) => String(s.id) === String(activeScreenId)) || null
  }

  function injectStyles() {
    if (document.getElementById('screen-auth-shell-style')) return
    const style = document.createElement('style')
    style.id = 'screen-auth-shell-style'
    style.textContent = `
      /* 顶部左上角汉堡键 */
      .screen-hamburger-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        margin-right: 6px;
        border: 1px solid rgba(0, 242, 254, 0.38);
        border-radius: 5px;
        background: rgba(0, 242, 254, 0.08);
        color: #00f2fe;
        cursor: pointer;
        flex-shrink: 0;
        transition: all 0.18s ease;
      }
      .screen-hamburger-btn:hover {
        background: rgba(0, 242, 254, 0.2);
        border-color: #00f2fe;
        box-shadow: 0 0 12px rgba(0, 242, 254, 0.35);
      }
      .screen-hamburger-btn svg {
        width: 18px;
        height: 18px;
      }

      /* 顶部右侧当前用户徽章 + 退出 */
      .screen-user-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 8px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid rgba(0, 242, 254, 0.28);
        background: rgba(6, 18, 42, 0.72);
        color: #ccefff;
        font-family: -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
        font-size: 11px;
        white-space: nowrap;
        text-shadow: none;
      }
      .screen-user-chip .role-tag {
        font-size: 10px;
        padding: 1px 5px;
        border-radius: 3px;
        background: rgba(0, 242, 254, 0.14);
        color: #00f2fe;
      }
      .screen-user-chip .role-tag.is-normal {
        background: rgba(148, 163, 184, 0.18);
        color: #cbd5e1;
      }
      .screen-logout-btn {
        border: none;
        background: transparent;
        color: #ff8c96;
        font-size: 11px;
        cursor: pointer;
        padding: 0 2px;
        margin-left: 2px;
      }
      .screen-logout-btn:hover {
        color: #ffd1d6;
        text-decoration: underline;
      }

      /* 左侧滑出抽屉 */
      .screen-drawer-backdrop {
        position: fixed;
        inset: 0;
        z-index: 9998;
        background: rgba(2, 6, 18, 0.65);
        backdrop-filter: blur(4px);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.22s ease;
      }
      .screen-drawer-backdrop.is-open {
        opacity: 1;
        pointer-events: auto;
      }
      .screen-drawer {
        position: fixed;
        top: 0;
        left: 0;
        bottom: 0;
        z-index: 9999;
        width: 320px;
        max-width: 88vw;
        display: flex;
        flex-direction: column;
        background: linear-gradient(180deg, rgba(6, 15, 36, 0.98) 0%, rgba(3, 8, 22, 0.99) 100%);
        border-right: 1px solid rgba(0, 242, 254, 0.35);
        box-shadow: 12px 0 42px rgba(0, 0, 0, 0.72), 0 0 24px rgba(0, 242, 254, 0.12);
        transform: translateX(-100%);
        transition: transform 0.25s cubic-bezier(0.22, 1, 0.36, 1);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        color: #e2e8f0;
      }
      .screen-drawer.is-open {
        transform: translateX(0);
      }
      .drawer-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 16px 18px;
        border-bottom: 1px solid rgba(0, 242, 254, 0.18);
        background: linear-gradient(90deg, rgba(0, 242, 254, 0.1), transparent);
      }
      .drawer-brand {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .drawer-logo-pill {
        background: rgba(255, 255, 255, 0.96);
        border-radius: 6px;
        padding: 4px 8px;
        display: inline-flex;
        align-items: center;
      }
      .drawer-logo-pill img {
        height: 18px;
        width: auto;
        display: block;
      }
      .drawer-title {
        font-size: 15px;
        font-weight: 700;
        color: #f0f9ff;
        letter-spacing: 0.8px;
        white-space: nowrap;
      }
      .drawer-close-btn {
        width: 28px;
        height: 28px;
        border: 1px solid rgba(255, 255, 255, 0.15);
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1;
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .drawer-close-btn:hover {
        border-color: #00f2fe;
        color: #00f2fe;
      }
      .drawer-user-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 18px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        background: rgba(0, 0, 0, 0.22);
        font-size: 12px;
      }
      .drawer-user-meta {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .drawer-user-name {
        font-weight: 600;
        color: #fff;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .drawer-user-role {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 3px;
        background: rgba(0, 242, 254, 0.15);
        color: #00f2fe;
        white-space: nowrap;
      }
      .drawer-user-role.is-normal {
        background: rgba(148, 163, 184, 0.18);
        color: #cbd5e1;
      }
      .drawer-logout {
        border: 1px solid rgba(255, 92, 108, 0.38);
        background: rgba(255, 59, 48, 0.1);
        color: #ff99a4;
        padding: 3px 9px;
        border-radius: 4px;
        font-size: 11px;
        cursor: pointer;
      }
      .drawer-logout:hover {
        background: rgba(255, 59, 48, 0.24);
        color: #fff;
      }
      .drawer-body {
        flex: 1;
        overflow-y: auto;
        padding: 14px 14px 10px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .drawer-section-label {
        font-size: 11px;
        color: #6f94b2;
        padding: 0 4px;
        letter-spacing: 0.6px;
      }
      .drawer-order-toast {
        padding: 6px 10px;
        border-radius: 5px;
        font-size: 11px;
        line-height: 1.4;
        background: rgba(16, 185, 129, 0.14);
        border: 1px solid rgba(16, 185, 129, 0.42);
        color: #6ee7b7;
      }
      .drawer-order-toast.is-error {
        background: rgba(255, 59, 48, 0.14);
        border-color: rgba(255, 92, 108, 0.45);
        color: #ffb3ba;
      }
      .drawer-order-toast[hidden] {
        display: none !important;
      }
      .drawer-screen-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .screen-card {
        position: relative;
        overflow: hidden;
        padding: 13px 14px;
        border: 1px solid rgba(56, 189, 248, 0.2);
        border-radius: 7px;
        background: rgba(9, 24, 52, 0.72);
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        touch-action: manipulation;
        transition: border-color 0.18s, background 0.18s, transform 0.12s, box-shadow 0.18s;
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .screen-card:hover {
        border-color: rgba(0, 242, 254, 0.55);
        background: rgba(12, 34, 72, 0.85);
      }
      .screen-card.is-active {
        border-color: #00f2fe;
        background: linear-gradient(120deg, rgba(0, 242, 254, 0.18), rgba(14, 52, 102, 0.85));
        box-shadow: inset 3px 0 0 #00f2fe, 0 0 14px rgba(0, 242, 254, 0.16);
      }
      .screen-card.is-dragging {
        opacity: 0.92;
        border-color: #fbbf24;
        background: rgba(16, 46, 92, 0.96);
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55), 0 0 16px rgba(251, 191, 36, 0.28);
        transform: scale(1.015);
        z-index: 20;
        cursor: grabbing;
      }
      .screen-drag-handle {
        flex-shrink: 0;
        width: 18px;
        height: 30px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #64748b;
        cursor: grab;
        touch-action: none;
        border-radius: 4px;
        transition: color 0.16s, background 0.16s;
      }
      .screen-drag-handle:hover {
        color: #00f2fe;
        background: rgba(0, 242, 254, 0.1);
      }
      .screen-drag-handle:active {
        cursor: grabbing;
      }
      .screen-drag-handle svg {
        width: 14px;
        height: 14px;
      }
      .screen-card-content {
        flex: 1;
        min-width: 0;
      }
      .screen-card-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 5px;
      }
      .screen-card-name {
        font-size: 14px;
        font-weight: 600;
        color: #f1f5f9;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .screen-card-badges {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .screen-card-home-dot {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(251, 191, 36, 0.18);
        color: #fbbf24;
        border: 1px solid rgba(251, 191, 36, 0.52);
        flex-shrink: 0;
      }
      .screen-card-active-dot {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.2);
        color: #34d399;
        border: 1px solid rgba(16, 185, 129, 0.45);
        flex-shrink: 0;
      }
      .screen-card-meta {
        font-size: 11px;
        color: #8ca3b8;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .screen-card-meta.is-blank {
        color: #fbbf24;
      }
      .screen-card-press-bar {
        position: absolute;
        left: 0;
        bottom: 0;
        height: 3px;
        width: 0;
        background: linear-gradient(90deg, #ff6b6b, #ff2e4c);
        box-shadow: 0 0 10px rgba(255, 46, 76, 0.8);
        pointer-events: none;
      }
      .screen-card.is-pressing {
        transform: scale(0.985);
        border-color: rgba(255, 92, 108, 0.72);
      }
      .screen-card.is-pressing .screen-card-press-bar {
        width: 100%;
        transition: width ${LONG_PRESS_MS}ms linear;
      }
      .drawer-hint {
        text-align: center;
        font-size: 11px;
        color: #5e7e99;
        padding: 4px 8px;
      }
      .drawer-footer {
        padding: 14px;
        border-top: 1px solid rgba(0, 242, 254, 0.16);
        background: rgba(2, 8, 22, 0.85);
      }
      .drawer-add-btn {
        width: 100%;
        height: 44px;
        border: 1px dashed rgba(0, 242, 254, 0.6);
        border-radius: 7px;
        background: rgba(0, 242, 254, 0.08);
        color: #00f2fe;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        transition: all 0.18s ease;
      }
      .drawer-add-btn:hover {
        background: rgba(0, 242, 254, 0.2);
        border-style: solid;
        box-shadow: 0 0 16px rgba(0, 242, 254, 0.28);
      }
      .drawer-add-btn .plus-glyph {
        font-size: 20px;
        line-height: 1;
      }

      /* 通用弹框 */
      .shell-modal-overlay {
        position: fixed;
        inset: 0;
        z-index: 10050;
        background: rgba(2, 6, 18, 0.78);
        backdrop-filter: blur(8px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
      }
      .shell-modal {
        width: 100%;
        max-width: 420px;
        background: #07122b;
        border: 1px solid rgba(0, 242, 254, 0.45);
        border-radius: 8px;
        padding: 22px 24px;
        box-shadow: 0 20px 56px rgba(0, 0, 0, 0.8), 0 0 28px rgba(0, 242, 254, 0.18);
        color: #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
      }
      .shell-modal.is-danger {
        border-color: rgba(255, 92, 108, 0.65);
        box-shadow: 0 20px 56px rgba(0, 0, 0, 0.8), 0 0 28px rgba(255, 59, 48, 0.2);
      }
      .shell-modal h3 {
        font-size: 16px;
        margin-bottom: 10px;
        color: #fff;
      }
      .shell-modal p {
        font-size: 13px;
        line-height: 1.55;
        color: #9fb3c8;
        margin-bottom: 14px;
      }
      .shell-modal-input {
        width: 100%;
        height: 38px;
        padding: 0 12px;
        margin-bottom: 16px;
        border: 1px solid rgba(0, 242, 254, 0.35);
        border-radius: 5px;
        background: rgba(3, 10, 26, 0.9);
        color: #fff;
        font-size: 13px;
        outline: none;
      }
      .shell-modal-input:focus {
        border-color: #00f2fe;
        box-shadow: 0 0 10px rgba(0, 242, 254, 0.25);
      }
      .shell-modal-actions {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
      }
      .shell-btn {
        height: 34px;
        padding: 0 16px;
        border-radius: 5px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid transparent;
      }
      .shell-btn-cancel {
        background: rgba(255, 255, 255, 0.08);
        border-color: rgba(255, 255, 255, 0.16);
        color: #e2e8f0;
      }
      .shell-btn-cancel:hover {
        background: rgba(255, 255, 255, 0.15);
      }
      .shell-btn-primary {
        background: #00f2fe;
        color: #03101f;
      }
      .shell-btn-primary:hover {
        background: #80f9ff;
      }
      .shell-btn-danger {
        background: #ef4444;
        color: #fff;
      }
      .shell-btn-danger:hover {
        background: #f87171;
      }
      .shell-btn:disabled {
        opacity: 0.6;
        cursor: wait;
      }

      /* 空白大屏引导浮条 */
      .blank-screen-cta {
        position: fixed;
        left: 50%;
        bottom: 24px;
        transform: translateX(-50%);
        z-index: 900;
        display: flex;
        align-items: center;
        gap: 14px;
        padding: 12px 20px;
        border-radius: 8px;
        background: rgba(7, 18, 43, 0.96);
        border: 1px solid rgba(251, 191, 36, 0.58);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.7), 0 0 22px rgba(251, 191, 36, 0.18);
        color: #fef3c7;
        font-size: 13px;
        font-family: -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
      }

      /* 空权限状态覆盖页 */
      .empty-perm-overlay {
        position: fixed;
        inset: 0;
        z-index: 10020;
        display: flex;
        align-items: center;
        justify-content: center;
        background: radial-gradient(circle at center, #0a1836 0%, #030611 100%);
        padding: 24px;
        font-family: -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
      }
      .empty-perm-card {
        max-width: 460px;
        width: 100%;
        text-align: center;
        padding: 36px 32px;
        border-radius: 10px;
        background: rgba(7, 18, 43, 0.92);
        border: 1px solid rgba(0, 242, 254, 0.35);
        box-shadow: 0 20px 56px rgba(0, 0, 0, 0.75);
      }
      .empty-perm-logo {
        display: inline-flex;
        padding: 12px 22px;
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.96);
        margin-bottom: 20px;
      }
      .empty-perm-logo img {
        height: 28px;
        width: auto;
      }
      .empty-perm-card h2 {
        color: #f8fafc;
        font-size: 20px;
        margin-bottom: 10px;
      }
      .empty-perm-card p {
        color: #94a3b8;
        font-size: 13px;
        line-height: 1.6;
        margin-bottom: 22px;
      }
      .empty-perm-actions {
        display: flex;
        justify-content: center;
        gap: 12px;
      }

      /* 设置弹框增强与用户管理页签 */
      .modal-container.shell-enhanced {
        width: 760px !important;
        max-width: calc(100% - 80px) !important;
        max-height: 920px !important;
        display: flex !important;
        flex-direction: column !important;
      }
      .modal-container.shell-enhanced .modal-body {
        overflow-y: auto !important;
        flex: 1 1 auto !important;
        min-height: 0 !important;
      }
      .settings-tabs-bar {
        display: flex;
        gap: 6px;
        padding: 10px 20px 0;
        border-bottom: 1px solid rgba(0, 242, 254, 0.2);
        background: rgba(4, 12, 30, 0.75);
        flex-shrink: 0;
      }
      .settings-tab-btn {
        padding: 8px 16px;
        border: 1px solid transparent;
        border-bottom: none;
        border-radius: 5px 5px 0 0;
        background: transparent;
        color: #8ca3b8;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        margin-bottom: -1px;
        transition: all 0.16s ease;
      }
      .settings-tab-btn:hover {
        color: #e0f2fe;
      }
      .settings-tab-btn.is-active {
        color: #00f2fe;
        background: rgba(6, 12, 38, 0.95);
        border-color: rgba(0, 242, 254, 0.35);
        border-bottom: 1px solid #060c26;
      }
      .screen-rename-row {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .user-mgmt-pane {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding: 18px 20px 22px;
        overflow-y: auto;
        flex: 1 1 auto;
        min-height: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif;
      }
      .user-mgmt-pane[hidden] {
        display: none !important;
      }
      .user-mgmt-toolbar {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
      }
      .user-mgmt-toolbar h4 {
        font-size: 14px;
        color: #e2e8f0;
      }
      .user-mgmt-toolbar small {
        color: #7c97b0;
        font-size: 11px;
        display: block;
        margin-top: 2px;
      }
      .user-mgmt-msg {
        padding: 8px 12px;
        border-radius: 5px;
        font-size: 12px;
      }
      .user-mgmt-msg.is-success {
        background: rgba(16, 185, 129, 0.14);
        border: 1px solid rgba(16, 185, 129, 0.4);
        color: #6ee7b7;
      }
      .user-mgmt-msg.is-error {
        background: rgba(255, 59, 48, 0.14);
        border: 1px solid rgba(255, 92, 108, 0.45);
        color: #ffb3ba;
      }
      .user-form-card {
        padding: 14px 16px;
        border: 1px solid rgba(0, 242, 254, 0.3);
        border-radius: 6px;
        background: rgba(4, 15, 36, 0.85);
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .user-form-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
      }
      .user-form-field label {
        display: block;
        font-size: 11px;
        color: #94a3b8;
        margin-bottom: 5px;
      }
      .user-form-field input {
        width: 100%;
        height: 34px;
        padding: 0 10px;
        border: 1px solid rgba(0, 242, 254, 0.28);
        border-radius: 4px;
        background: rgba(2, 8, 22, 0.9);
        color: #fff;
        font-size: 12px;
        outline: none;
      }
      .user-form-field input:focus {
        border-color: #00f2fe;
      }
      .perm-screens-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 6px;
        font-size: 11px;
        color: #94a3b8;
      }
      .perm-quick-links {
        display: flex;
        gap: 10px;
      }
      .perm-quick-btn {
        border: none;
        background: transparent;
        color: #38bdf8;
        font-size: 11px;
        cursor: pointer;
        padding: 0;
      }
      .perm-quick-btn:hover {
        text-decoration: underline;
      }
      .perm-screen-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
        gap: 8px;
      }
      .perm-screen-item {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 10px;
        border-radius: 5px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(15, 32, 64, 0.55);
        font-size: 12px;
        color: #e2e8f0;
        cursor: pointer;
      }
      .perm-screen-item:hover {
        border-color: rgba(0, 242, 254, 0.45);
      }
      .user-table-wrap {
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 6px;
        overflow: hidden;
      }
      .user-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
      }
      .user-table th {
        text-align: left;
        padding: 9px 12px;
        background: rgba(0, 242, 254, 0.08);
        color: #9cc6e0;
        font-weight: 600;
        border-bottom: 1px solid rgba(0, 242, 254, 0.16);
      }
      .user-table td {
        padding: 9px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.05);
        color: #e2e8f0;
        vertical-align: middle;
      }
      .user-table tr:last-child td {
        border-bottom: none;
      }
      .u-badge {
        display: inline-block;
        padding: 2px 7px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
      }
      .u-badge.is-admin {
        background: rgba(0, 242, 254, 0.16);
        color: #00f2fe;
        border: 1px solid rgba(0, 242, 254, 0.4);
      }
      .u-badge.is-normal {
        background: rgba(148, 163, 184, 0.16);
        color: #cbd5e1;
        border: 1px solid rgba(148, 163, 184, 0.35);
      }
      .u-badge.is-ok {
        background: rgba(16, 185, 129, 0.16);
        color: #34d399;
      }
      .u-badge.is-off {
        background: rgba(255, 59, 48, 0.16);
        color: #ff808b;
      }
      .u-screen-tags {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
      }
      .u-screen-tag {
        padding: 1px 6px;
        border-radius: 3px;
        font-size: 10px;
        background: rgba(56, 189, 248, 0.14);
        color: #7dd3fc;
        border: 1px solid rgba(56, 189, 248, 0.28);
      }
      .u-actions {
        display: flex;
        gap: 6px;
        flex-wrap: wrap;
      }
      .u-action-btn {
        padding: 3px 8px;
        border-radius: 3px;
        font-size: 11px;
        border: 1px solid rgba(0, 242, 254, 0.35);
        background: rgba(0, 242, 254, 0.08);
        color: #7dd3fc;
        cursor: pointer;
      }
      .u-action-btn:hover {
        background: rgba(0, 242, 254, 0.22);
      }
      .u-action-btn.is-warn {
        border-color: rgba(251, 191, 36, 0.45);
        background: rgba(251, 191, 36, 0.1);
        color: #fde68a;
      }
      .u-action-btn.is-danger {
        border-color: rgba(255, 92, 108, 0.45);
        background: rgba(255, 59, 48, 0.1);
        color: #fda4af;
      }
    `
    document.head.appendChild(style)
  }

  let backdropEl = null
  let drawerEl = null

  function ensureDrawer() {
    if (drawerEl && document.body.contains(drawerEl)) return drawerEl
    backdropEl = document.createElement('div')
    backdropEl.className = 'screen-drawer-backdrop'
    backdropEl.addEventListener('click', closeDrawer)

    drawerEl = document.createElement('aside')
    drawerEl.className = 'screen-drawer'
    drawerEl.setAttribute('aria-label', '大屏切换侧边栏')
    document.body.append(backdropEl, drawerEl)
    return drawerEl
  }

  function openDrawer() {
    ensureDrawer()
    renderDrawerContent()
    shellState.drawerOpen = true
    backdropEl.classList.add('is-open')
    drawerEl.classList.add('is-open')
  }

  function closeDrawer() {
    shellState.drawerOpen = false
    backdropEl?.classList.remove('is-open')
    drawerEl?.classList.remove('is-open')
  }

  function openCreateScreenModal() {
    closeDrawer()
    const overlay = document.createElement('div')
    overlay.className = 'shell-modal-overlay'
    const modal = document.createElement('div')
    modal.className = 'shell-modal'
    modal.innerHTML = `
      <h3>新增空白监控大屏</h3>
      <p>创建后会生成一个独立空白大屏并自动打开设置面板，供您单独配置该大屏的腾讯文档 API 数据源。</p>
      <input type="text" class="shell-modal-input" placeholder="例如：二车间焊接大屏（留空自动命名）" maxlength="100" />
      <div class="shell-modal-actions">
        <button type="button" class="shell-btn shell-btn-cancel" data-act="cancel">取消</button>
        <button type="button" class="shell-btn shell-btn-primary" data-act="confirm">创建并配置 API</button>
      </div>
    `
    overlay.appendChild(modal)
    document.body.appendChild(overlay)

    const input = modal.querySelector('input')
    const confirmBtn = modal.querySelector('[data-act="confirm"]')
    const close = () => overlay.remove()

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close()
    })
    modal.querySelector('[data-act="cancel"]').addEventListener('click', close)
    const submit = async () => {
      confirmBtn.disabled = true
      confirmBtn.textContent = '创建中...'
      try {
        const res = await fetch('/api/screens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: (input.value || '').trim() || null }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          alert(data.detail || '创建大屏失败')
          confirmBtn.disabled = false
          confirmBtn.textContent = '创建并配置 API'
          return
        }
        close()
        switchScreen(data.id, { openSettings: true })
      } catch {
        alert('网络错误，创建失败')
        confirmBtn.disabled = false
        confirmBtn.textContent = '创建并配置 API'
      }
    }
    confirmBtn.addEventListener('click', submit)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void submit()
    })
    input.focus()
  }

  function openDeleteScreenModal(screen) {
    const overlay = document.createElement('div')
    overlay.className = 'shell-modal-overlay'
    const modal = document.createElement('div')
    modal.className = 'shell-modal is-danger'
    modal.innerHTML = `
      <h3>确认删除大屏</h3>
      <p>确定要删除大屏「<strong>${escapeHtml(screen.name)}</strong>」吗？删除后该大屏的数据缓存、API 配置以及普通用户的对应访问权限都会一并移除。</p>
      <div class="shell-modal-actions">
        <button type="button" class="shell-btn shell-btn-cancel" data-act="cancel">取消</button>
        <button type="button" class="shell-btn shell-btn-danger" data-act="confirm">确认删除</button>
      </div>
    `
    overlay.appendChild(modal)
    document.body.appendChild(overlay)

    const confirmBtn = modal.querySelector('[data-act="confirm"]')
    const close = () => overlay.remove()

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close()
    })
    modal.querySelector('[data-act="cancel"]').addEventListener('click', close)
    confirmBtn.addEventListener('click', async () => {
      confirmBtn.disabled = true
      confirmBtn.textContent = '删除中...'
      try {
        const res = await fetch(`/api/screens/${encodeURIComponent(screen.id)}`, {
          method: 'DELETE',
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          alert(data.detail || '删除失败')
          confirmBtn.disabled = false
          confirmBtn.textContent = '确认删除'
          return
        }
        close()
        shellState.screens = shellState.screens.filter((s) => s.id !== screen.id)
        if (String(activeScreenId) === String(screen.id)) {
          if (shellState.screens.length > 0) {
            switchScreen(shellState.screens[0].id)
          } else {
            activeScreenId = ''
            localStorage.removeItem(SCREEN_KEY)
            closeDrawer()
            renderEmptyState()
          }
        } else {
          renderDrawerContent()
        }
      } catch {
        alert('网络错误，删除失败')
        confirmBtn.disabled = false
        confirmBtn.textContent = '确认删除'
      }
    })
  }

  let orderToastTimer = 0
  let orderToastState = { text: '', isError: false }

  function showOrderToast(text, isError = false) {
    orderToastState = { text, isError }
    const el = drawerEl?.querySelector('[data-drawer-order-toast]')
    if (el) {
      el.textContent = text
      el.classList.toggle('is-error', Boolean(isError))
      el.hidden = !text
    }
    if (orderToastTimer) window.clearTimeout(orderToastTimer)
    if (text) {
      orderToastTimer = window.setTimeout(() => {
        orderToastTimer = 0
        orderToastState = { text: '', isError: false }
        const toast = drawerEl?.querySelector('[data-drawer-order-toast]')
        if (toast) toast.hidden = true
      }, 2500)
    }
  }

  function syncHomeBadgesInList(listEl) {
    if (!listEl) return
    const cards = listEl.querySelectorAll('[data-screen-card]')
    cards.forEach((card, index) => {
      const badges = card.querySelector('.screen-card-badges')
      if (!badges) return
      const existing = badges.querySelector('.screen-card-home-dot')
      if (index === 0) {
        if (!existing) {
          const homeBadge = document.createElement('span')
          homeBadge.className = 'screen-card-home-dot'
          homeBadge.textContent = '首页'
          badges.insertBefore(homeBadge, badges.firstChild)
        }
      } else if (existing) {
        existing.remove()
      }
    })
  }

  function renderDrawerContent() {
    const drawer = ensureDrawer()
    const admin = isSuperadmin()
    const username = shellState.user?.username || ''

    const handleSvg =
      '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
      '<circle cx="5" cy="3.5" r="1.3"></circle><circle cx="11" cy="3.5" r="1.3"></circle>' +
      '<circle cx="5" cy="8" r="1.3"></circle><circle cx="11" cy="8" r="1.3"></circle>' +
      '<circle cx="5" cy="12.5" r="1.3"></circle><circle cx="11" cy="12.5" r="1.3"></circle>' +
      '</svg>'

    const cardsHtml = shellState.screens
      .map((s, idx) => {
        const isActive = String(s.id) === String(activeScreenId)
        const isHome = idx === 0
        const isBlank = !s.book_id && !s.record_count
        const metaText = isBlank
          ? '空白大屏 · 待配置 API'
          : `${s.has_token ? '已配置 API' : '未配置令牌'} · ${s.record_count} 道焊口`
        return `
          <div class="screen-card ${isActive ? 'is-active' : ''}" data-screen-card="${s.id}">
            ${
              admin
                ? `<div class="screen-drag-handle" data-drag-handle title="拖拽调整顺序（最上方为首页）">${handleSvg}</div>`
                : ''
            }
            <div class="screen-card-content">
              <div class="screen-card-top">
                <div class="screen-card-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</div>
                <div class="screen-card-badges">
                  ${isHome ? '<span class="screen-card-home-dot">首页</span>' : ''}
                  ${isActive ? '<span class="screen-card-active-dot">当前</span>' : ''}
                </div>
              </div>
              <div class="screen-card-meta ${isBlank ? 'is-blank' : ''}">${escapeHtml(metaText)}</div>
            </div>
            <div class="screen-card-press-bar"></div>
          </div>
        `
      })
      .join('')

    drawer.innerHTML = `
      <div class="drawer-header">
        <div class="drawer-brand">
          <div class="drawer-logo-pill">
            <img src="/assets/xlx-logo.png" alt="心连心" />
          </div>
          <span class="drawer-title">监控大屏</span>
        </div>
        <button type="button" class="drawer-close-btn" data-drawer-close title="收起侧边栏">×</button>
      </div>
      <div class="drawer-user-bar">
        <div class="drawer-user-meta">
          <span class="drawer-user-name">${escapeHtml(username)}</span>
          <span class="drawer-user-role ${admin ? '' : 'is-normal'}">${admin ? '超级管理员' : '普通用户'}</span>
        </div>
        <button type="button" class="drawer-logout" data-drawer-logout>退出登录</button>
      </div>
      <div class="drawer-body">
        <div class="drawer-section-label">可访问大屏（${shellState.screens.length}）</div>
        <div class="drawer-order-toast ${orderToastState.isError ? 'is-error' : ''}" data-drawer-order-toast ${orderToastState.text ? '' : 'hidden'}>${escapeHtml(orderToastState.text)}</div>
        <div class="drawer-screen-list" data-drawer-screen-list>
          ${cardsHtml || '<div class="drawer-hint">暂无大屏</div>'}
        </div>
        ${admin ? '<div class="drawer-hint">单击切换 · 拖拽排序（顶部为首页）· 长按删除</div>' : ''}
      </div>
      ${
        admin
          ? `<div class="drawer-footer">
              <button type="button" class="drawer-add-btn" data-drawer-add>
                <span class="plus-glyph">＋</span>
                <span>添加空白大屏</span>
              </button>
            </div>`
          : ''
      }
    `

    drawer.querySelector('[data-drawer-close]')?.addEventListener('click', closeDrawer)
    drawer.querySelector('[data-drawer-logout]')?.addEventListener('click', logout)
    drawer.querySelector('[data-drawer-add]')?.addEventListener('click', openCreateScreenModal)

    const listEl = drawer.querySelector('[data-drawer-screen-list]')
    drawer.querySelectorAll('[data-screen-card]').forEach((card) => {
      const sid = Number(card.getAttribute('data-screen-card'))
      const screenObj = shellState.screens.find((s) => s.id === sid)
      if (!screenObj) return

      let pressTimer = 0
      let suppressClick = false
      let dragging = false
      let startedOnHandle = false
      let startX = 0
      let startY = 0
      let pointerId = null
      let originalIds = []

      const cancelPress = () => {
        if (pressTimer) {
          window.clearTimeout(pressTimer)
          pressTimer = 0
        }
        card.classList.remove('is-pressing')
      }

      const cleanupPointerListeners = () => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerUp)
      }

      const repositionCard = (clientY) => {
        if (!listEl) return
        const siblings = Array.from(listEl.querySelectorAll('[data-screen-card]')).filter(
          (el) => el !== card,
        )
        let inserted = false
        for (const sib of siblings) {
          const rect = sib.getBoundingClientRect()
          if (clientY < rect.top + rect.height / 2) {
            if (sib.previousElementSibling !== card) {
              listEl.insertBefore(card, sib)
            }
            inserted = true
            break
          }
        }
        if (!inserted && listEl.lastElementChild !== card) {
          listEl.appendChild(card)
        }
        syncHomeBadgesInList(listEl)
      }

      const beginDrag = () => {
        if (dragging) return
        dragging = true
        suppressClick = true
        cancelPress()
        originalIds = shellState.screens.map((s) => Number(s.id))
        card.classList.add('is-dragging')
      }

      const onPointerMove = (e) => {
        if (pointerId !== null && e.pointerId !== pointerId) return
        const dx = Math.abs(e.clientX - startX)
        const dy = Math.abs(e.clientY - startY)
        if (!dragging) {
          if (startedOnHandle && (dx > 3 || dy > 3)) {
            beginDrag()
          } else if (!startedOnHandle && dy > 10 && dy >= dx) {
            beginDrag()
          } else {
            return
          }
        }
        e.preventDefault()
        repositionCard(e.clientY)
      }

      const onPointerUp = async (e) => {
        if (pointerId !== null && e.pointerId !== pointerId) return
        cleanupPointerListeners()
        cancelPress()
        pointerId = null

        if (!dragging) return
        dragging = false
        card.classList.remove('is-dragging')
        window.setTimeout(() => {
          suppressClick = false
        }, 50)

        if (!listEl) return
        const newIds = Array.from(listEl.querySelectorAll('[data-screen-card]'))
          .map((el) => Number(el.getAttribute('data-screen-card')))
          .filter((n) => Number.isFinite(n))

        const changed =
          newIds.length === originalIds.length &&
          newIds.some((id, idx) => id !== originalIds[idx])
        if (!changed) return

        const prevScreens = shellState.screens.slice()
        const screenMap = new Map(prevScreens.map((s) => [Number(s.id), s]))
        shellState.screens = newIds.map((id) => screenMap.get(id)).filter(Boolean)
        renderDrawerContent()

        try {
          const res = await fetch('/api/screens/order', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ screen_ids: newIds }),
          })
          const data = await res.json().catch(() => null)
          if (!res.ok) {
            shellState.screens = prevScreens
            renderDrawerContent()
            showOrderToast(data?.detail || '保存排序失败，已恢复原顺序', true)
            return
          }
          if (Array.isArray(data) && data.length > 0) {
            shellState.screens = data
            renderDrawerContent()
          }
          const homeName = shellState.screens[0]?.name || ''
          showOrderToast(`已更新排序 · 当前首页：${homeName}`)
        } catch {
          shellState.screens = prevScreens
          renderDrawerContent()
          showOrderToast('网络错误，保存排序失败', true)
        }
      }

      if (admin) {
        const startPress = (e) => {
          if (e.button !== undefined && e.button !== 0) return
          startedOnHandle = Boolean(e.target.closest?.('[data-drag-handle]'))
          startX = e.clientX
          startY = e.clientY
          pointerId = e.pointerId ?? null
          suppressClick = false
          dragging = false
          cancelPress()
          cleanupPointerListeners()

          if (startedOnHandle) {
            e.preventDefault()
          } else {
            card.classList.add('is-pressing')
            pressTimer = window.setTimeout(() => {
              pressTimer = 0
              suppressClick = true
              cleanupPointerListeners()
              pointerId = null
              card.classList.remove('is-pressing')
              openDeleteScreenModal(screenObj)
            }, LONG_PRESS_MS)
          }

          window.addEventListener('pointermove', onPointerMove, { passive: false })
          window.addEventListener('pointerup', onPointerUp)
          window.addEventListener('pointercancel', onPointerUp)
        }
        card.addEventListener('pointerdown', startPress)
        card.addEventListener('contextmenu', (e) => e.preventDefault())
      }

      card.addEventListener('click', (e) => {
        if (e.target.closest?.('[data-drag-handle]') && admin) {
          return
        }
        if (suppressClick) {
          suppressClick = false
          return
        }
        if (String(sid) === String(activeScreenId)) {
          closeDrawer()
          return
        }
        switchScreen(sid)
      })
    })
  }

  function ensureHeaderControls() {
    // 1. Hamburger button as FIRST child of .header-left with SVG only (NO <span>)
    const headerLeft = document.querySelector('.header-left')
    if (headerLeft && !headerLeft.querySelector('[data-screen-hamburger]')) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.dataset.screenHamburger = 'true'
      btn.className = 'screen-hamburger-btn'
      btn.title = '切换监控大屏'
      btn.setAttribute('aria-label', '打开大屏切换侧边栏')
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">' +
        '<line x1="3" y1="6" x2="21" y2="6"></line>' +
        '<line x1="3" y1="12" x2="21" y2="12"></line>' +
        '<line x1="3" y1="18" x2="21" y2="18"></line>' +
        '</svg>'
      btn.addEventListener('click', () => {
        if (shellState.drawerOpen) closeDrawer()
        else openDrawer()
      })
      headerLeft.insertBefore(btn, headerLeft.firstChild)
    }

    // 2. Append user chip at the END of .header-right (after Settings button)
    const headerRight = document.querySelector('.header-right')
    if (headerRight && shellState.user && !headerRight.querySelector('[data-screen-user-chip]')) {
      const admin = isSuperadmin()
      const chip = document.createElement('div')
      chip.dataset.screenUserChip = 'true'
      chip.className = 'screen-user-chip'
      chip.innerHTML =
        `<span class="u-name">${escapeHtml(shellState.user.username)}</span>` +
        `<span class="role-tag ${admin ? '' : 'is-normal'}">${admin ? '超管' : '普通'}</span>` +
        `<button type="button" class="screen-logout-btn" title="退出登录">退出</button>`
      chip.querySelector('.screen-logout-btn')?.addEventListener('click', logout)
      headerRight.appendChild(chip)
    }

    // 3. Auto-open settings after creating a blank screen
    if (shouldOpenSettings && !shellState.openSettingsDone) {
      const settingsBtn = document.querySelector('.header-right button[title="设置面板"]')
      if (settingsBtn) {
        shellState.openSettingsDone = true
        const cleanUrl = new URL(window.location.href)
        cleanUrl.searchParams.delete('openSettings')
        window.history.replaceState({}, '', cleanUrl.toString())
        window.setTimeout(() => settingsBtn.click(), 180)
      }
    }
  }

  function ensureBlankScreenCta() {
    const existing = document.getElementById('blank-screen-cta')
    if (!shellState.hydrated || !isSuperadmin()) {
      existing?.remove()
      return
    }
    const active = getActiveScreen()
    const isBlank = Boolean(active && !active.book_id && Number(active.record_count || 0) === 0)
    const modalOpen = Boolean(document.querySelector('.modal-container'))
    if (!isBlank || modalOpen) {
      existing?.remove()
      return
    }
    if (existing) return
    const bar = document.createElement('div')
    bar.id = 'blank-screen-cta'
    bar.className = 'blank-screen-cta'
    bar.innerHTML =
      `<span>当前「${escapeHtml(active.name)}」为空白大屏，尚未绑定腾讯文档 API 数据源</span>` +
      '<button type="button" class="shell-btn shell-btn-primary">立即配置 API</button>'
    bar.querySelector('button')?.addEventListener('click', () => {
      document.querySelector('.header-right button[title="设置面板"]')?.click()
    })
    document.body.appendChild(bar)
  }

  function renderEmptyState() {
    if (document.getElementById('empty-perm-overlay')) return
    const admin = isSuperadmin()
    const overlay = document.createElement('div')
    overlay.id = 'empty-perm-overlay'
    overlay.className = 'empty-perm-overlay'
    overlay.innerHTML = `
      <div class="empty-perm-card">
        <div class="empty-perm-logo">
          <img src="/assets/xlx-logo.png" alt="心连心" />
        </div>
        <h2>${admin ? '当前尚无监控大屏' : '暂无大屏访问权限'}</h2>
        <p>${
          admin
            ? '点击下方按钮创建一个新的空白大屏，并为其配置独立的腾讯文档 API 数据源。'
            : '您的账号尚未被分配任何可查看的监控大屏，请联系超级管理员在设置中为您分配权限。'
        }</p>
        <div class="empty-perm-actions">
          ${
            admin
              ? '<button type="button" class="shell-btn shell-btn-primary" data-act="add">＋ 添加空白大屏</button>'
              : ''
          }
          <button type="button" class="shell-btn shell-btn-cancel" data-act="logout">退出登录</button>
        </div>
      </div>
    `
    overlay.querySelector('[data-act="logout"]')?.addEventListener('click', logout)
    overlay.querySelector('[data-act="add"]')?.addEventListener('click', openCreateScreenModal)
    document.body.appendChild(overlay)
  }

  /* ---------- 设置弹框增强 + 超级管理员用户管理 ---------- */
  async function loadUsersList(pane) {
    try {
      const res = await fetch('/api/users')
      if (!res.ok) {
        const d = await res.json().catch(() => ({}))
        shellState.userMsg = { type: 'error', text: d.detail || '读取用户列表失败' }
      } else {
        shellState.allUsers = await res.json()
      }
    } catch {
      shellState.userMsg = { type: 'error', text: '网络错误，无法读取用户列表' }
    }
    if (pane && document.body.contains(pane)) renderUserMgmtPane(pane)
  }

  function renderUserMgmtPane(pane) {
    const screenMap = new Map(shellState.screens.map((s) => [s.id, s.name]))
    const editingUser =
      shellState.userFormMode === 'edit'
        ? shellState.allUsers.find((u) => u.id === shellState.editingUserId)
        : null
    const checkedIds = new Set(
      editingUser && Array.isArray(editingUser.allowed_screens)
        ? editingUser.allowed_screens.map(Number)
        : [],
    )

    const msgHtml = shellState.userMsg.text
      ? `<div class="user-mgmt-msg is-${shellState.userMsg.type}">${escapeHtml(shellState.userMsg.text)}</div>`
      : ''

    const formHtml = shellState.userFormOpen
      ? `
        <div class="user-form-card" data-user-form>
          <div style="font-size:13px;font-weight:600;color:#00f2fe;">
            ${editingUser ? `编辑用户权限：${escapeHtml(editingUser.username)}` : '新增普通用户'}
          </div>
          <div class="user-form-grid">
            <div class="user-form-field">
              <label>用户名</label>
              <input type="text" data-u-username value="${escapeHtml(editingUser?.username || '')}" ${editingUser ? 'disabled' : ''} placeholder="请输入用户名（至少2位）" />
            </div>
            <div class="user-form-field">
              <label>${editingUser ? '重置密码（留空则不修改）' : '登录密码'}</label>
              <input type="password" data-u-password placeholder="${editingUser ? '留空不修改' : '至少4位密码'}" />
            </div>
          </div>
          <div>
            <div class="perm-screens-head">
              <span>可查看的监控大屏权限（勾选指定）</span>
              <div class="perm-quick-links">
                <button type="button" class="perm-quick-btn" data-perm-all>全选</button>
                <button type="button" class="perm-quick-btn" data-perm-none>清空</button>
              </div>
            </div>
            <div class="perm-screen-grid">
              ${
                shellState.screens
                  .map(
                    (s) => `
                  <label class="perm-screen-item">
                    <input type="checkbox" data-perm-screen value="${s.id}" ${checkedIds.has(Number(s.id)) ? 'checked' : ''} />
                    <span title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</span>
                  </label>
                `,
                  )
                  .join('') || '<span style="font-size:12px;color:#64748b;">暂无可选大屏</span>'
              }
            </div>
          </div>
          <div class="shell-modal-actions">
            <button type="button" class="shell-btn shell-btn-cancel" data-u-cancel>取消</button>
            <button type="button" class="shell-btn shell-btn-primary" data-u-save>保存用户</button>
          </div>
        </div>
      `
      : ''

    const rowsHtml = shellState.allUsers
      .map((u) => {
        const isSup = Boolean(u.is_superadmin)
        const tagsHtml = isSup
          ? '<span class="u-screen-tag">全部大屏</span>'
          : (u.allowed_screens || []).length > 0
            ? (u.allowed_screens || [])
                .map((sid) => `<span class="u-screen-tag">${escapeHtml(screenMap.get(Number(sid)) || `大屏#${sid}`)}</span>`)
                .join('')
            : '<span style="color:#64748b;font-size:11px;">未分配</span>'
        const actionsHtml = isSup
          ? '<span style="font-size:11px;color:#64748b;">受保护</span>'
          : `
            <div class="u-actions">
              <button type="button" class="u-action-btn" data-u-edit="${u.id}">编辑权限</button>
              <button type="button" class="u-action-btn is-warn" data-u-toggle="${u.id}" data-active="${u.is_active ? '1' : '0'}">${u.is_active ? '禁用' : '启用'}</button>
              <button type="button" class="u-action-btn is-danger" data-u-del="${u.id}" data-u-name="${escapeHtml(u.username)}">删除</button>
            </div>
          `
        return `
          <tr>
            <td style="font-weight:600;color:#fff;">${escapeHtml(u.username)}</td>
            <td><span class="u-badge ${isSup ? 'is-admin' : 'is-normal'}">${isSup ? '超级管理员' : '普通用户'}</span></td>
            <td><div class="u-screen-tags">${tagsHtml}</div></td>
            <td><span class="u-badge ${u.is_active ? 'is-ok' : 'is-off'}">${u.is_active ? '启用' : '禁用'}</span></td>
            <td>${actionsHtml}</td>
          </tr>
        `
      })
      .join('')

    pane.innerHTML = `
      <div class="user-mgmt-toolbar">
        <div>
          <h4>账号与大屏权限管理</h4>
          <small>超级管理员默认拥有全部大屏权限，普通用户仅可查看勾选授权的大屏</small>
        </div>
        <button type="button" class="shell-btn shell-btn-primary" data-u-add>＋ 新增普通用户</button>
      </div>
      ${msgHtml}
      ${formHtml}
      <div class="user-table-wrap">
        <table class="user-table">
          <thead>
            <tr>
              <th style="width:110px;">用户名</th>
              <th style="width:94px;">角色</th>
              <th>授权大屏</th>
              <th style="width:66px;">状态</th>
              <th style="width:170px;">操作</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || '<tr><td colspan="5" style="text-align:center;color:#64748b;padding:20px;">暂无用户数据</td></tr>'}
          </tbody>
        </table>
      </div>
    `

    pane.querySelector('[data-u-add]')?.addEventListener('click', () => {
      shellState.userFormOpen = true
      shellState.userFormMode = 'create'
      shellState.editingUserId = null
      shellState.userMsg = { type: '', text: '' }
      renderUserMgmtPane(pane)
    })
    pane.querySelector('[data-u-cancel]')?.addEventListener('click', () => {
      shellState.userFormOpen = false
      shellState.editingUserId = null
      renderUserMgmtPane(pane)
    })
    pane.querySelector('[data-perm-all]')?.addEventListener('click', () => {
      pane.querySelectorAll('[data-perm-screen]').forEach((cb) => {
        cb.checked = true
      })
    })
    pane.querySelector('[data-perm-none]')?.addEventListener('click', () => {
      pane.querySelectorAll('[data-perm-screen]').forEach((cb) => {
        cb.checked = false
      })
    })
    pane.querySelector('[data-u-save]')?.addEventListener('click', async () => {
      const username = (pane.querySelector('[data-u-username]')?.value || '').trim()
      const password = pane.querySelector('[data-u-password]')?.value || ''
      const allowed_screens = Array.from(pane.querySelectorAll('[data-perm-screen]:checked')).map(
        (cb) => Number(cb.value),
      )

      if (shellState.userFormMode === 'create') {
        if (username.length < 2) {
          shellState.userMsg = { type: 'error', text: '用户名至少需要 2 个字符' }
          renderUserMgmtPane(pane)
          return
        }
        if (password.length < 4) {
          shellState.userMsg = { type: 'error', text: '密码至少需要 4 位' }
          renderUserMgmtPane(pane)
          return
        }
        const res = await fetch('/api/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username,
            password,
            role_names: ['guest'],
            allowed_screens,
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          shellState.userMsg = { type: 'error', text: data.detail || '创建用户失败' }
          renderUserMgmtPane(pane)
          return
        }
        shellState.userFormOpen = false
        shellState.userMsg = { type: 'success', text: `已创建用户「${username}」` }
        await loadUsersList(pane)
      } else {
        const payload = { allowed_screens }
        if (password) {
          if (password.length < 4) {
            shellState.userMsg = { type: 'error', text: '新密码至少需要 4 位' }
            renderUserMgmtPane(pane)
            return
          }
          payload.password = password
        }
        const res = await fetch(`/api/users/${encodeURIComponent(shellState.editingUserId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          shellState.userMsg = { type: 'error', text: data.detail || '更新用户失败' }
          renderUserMgmtPane(pane)
          return
        }
        shellState.userFormOpen = false
        shellState.editingUserId = null
        shellState.userMsg = { type: 'success', text: '用户权限已更新' }
        await loadUsersList(pane)
      }
    })

    pane.querySelectorAll('[data-u-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        shellState.userFormOpen = true
        shellState.userFormMode = 'edit'
        shellState.editingUserId = Number(btn.getAttribute('data-u-edit'))
        shellState.userMsg = { type: '', text: '' }
        renderUserMgmtPane(pane)
      })
    })
    pane.querySelectorAll('[data-u-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = Number(btn.getAttribute('data-u-toggle'))
        const currentlyActive = btn.getAttribute('data-active') === '1'
        const res = await fetch(`/api/users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_active: !currentlyActive }),
        })
        if (!res.ok) {
          const d = await res.json().catch(() => ({}))
          shellState.userMsg = { type: 'error', text: d.detail || '操作失败' }
        } else {
          shellState.userMsg = { type: 'success', text: currentlyActive ? '用户已禁用' : '用户已启用' }
        }
        await loadUsersList(pane)
      })
    })
    pane.querySelectorAll('[data-u-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = Number(btn.getAttribute('data-u-del'))
        const uname = btn.getAttribute('data-u-name') || ''
        if (!window.confirm(`确定要删除用户「${uname}」吗？`)) return
        const res = await fetch(`/api/users/${encodeURIComponent(uid)}`, { method: 'DELETE' })
        if (!res.ok) {
          const d = await res.json().catch(() => ({}))
          shellState.userMsg = { type: 'error', text: d.detail || '删除失败' }
        } else {
          shellState.userMsg = { type: 'success', text: `已删除用户「${uname}」` }
        }
        await loadUsersList(pane)
      })
    })
  }

  function enhanceSettingsModal() {
    const modal = document.querySelector('.modal-container')
    if (!modal || !shellState.hydrated) return

    const body = modal.querySelector('.modal-body')
    if (!body) return
    modal.classList.add('shell-enhanced')

    const admin = isSuperadmin()
    if (!admin) {
      // Hide Tencent Docs API configuration group from normal users
      const firstGroup = body.querySelector('.settings-group')
      if (firstGroup && firstGroup.textContent?.includes('腾讯文档数据源')) {
        firstGroup.style.display = 'none'
      }
      return
    }

    if (modal.dataset.shellSettingsEnhanced === 'true') return
    modal.dataset.shellSettingsEnhanced = 'true'
    shellState.settingsTab = 'config'
    shellState.userFormOpen = false
    shellState.editingUserId = null
    shellState.userMsg = { type: '', text: '' }

    // Tab bar
    const tabBar = document.createElement('div')
    tabBar.className = 'settings-tabs-bar'
    tabBar.innerHTML =
      '<button type="button" class="settings-tab-btn is-active" data-stab="config">大屏参数与 API 配置</button>' +
      '<button type="button" class="settings-tab-btn" data-stab="users">用户管理</button>'
    body.parentNode.insertBefore(tabBar, body)

    // Prepend current screen rename group in config tab
    const active = getActiveScreen()
    if (active && !body.querySelector('[data-screen-rename-group]')) {
      const grp = document.createElement('div')
      grp.className = 'settings-group'
      grp.dataset.screenRenameGroup = 'true'
      grp.innerHTML = `
        <div class="settings-group-title">当前监控大屏信息</div>
        <div class="screen-rename-row">
          <input type="text" class="form-control" data-rename-input value="${escapeHtml(active.name)}" placeholder="大屏显示名称" />
          <button type="button" class="btn btn-primary" data-rename-save style="min-width:86px;">重命名</button>
        </div>
        <div data-rename-msg style="font-size:11px;color:#10b981;" hidden></div>
      `
      body.insertBefore(grp, body.firstChild)

      const renameInput = grp.querySelector('[data-rename-input]')
      const renameBtn = grp.querySelector('[data-rename-save]')
      const renameMsg = grp.querySelector('[data-rename-msg]')
      renameBtn?.addEventListener('click', async () => {
        const nextName = (renameInput.value || '').trim()
        if (!nextName) return
        renameBtn.disabled = true
        try {
          const res = await fetch(`/api/screens/${encodeURIComponent(active.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: nextName }),
          })
          const data = await res.json().catch(() => ({}))
          if (res.ok) {
            active.name = data.name
            if (renameMsg) {
              renameMsg.hidden = false
              renameMsg.style.color = '#10b981'
              renameMsg.textContent = `已重命名为「${data.name}」`
            }
          } else if (renameMsg) {
            renameMsg.hidden = false
            renameMsg.style.color = '#ff6b75'
            renameMsg.textContent = data.detail || '重命名失败'
          }
        } catch {
          if (renameMsg) {
            renameMsg.hidden = false
            renameMsg.style.color = '#ff6b75'
            renameMsg.textContent = '网络错误'
          }
        } finally {
          renameBtn.disabled = false
        }
      })
    }

    // User management pane
    const userPane = document.createElement('div')
    userPane.className = 'user-mgmt-pane'
    userPane.hidden = true
    body.parentNode.insertBefore(userPane, body.nextSibling)

    tabBar.querySelectorAll('[data-stab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-stab')
        shellState.settingsTab = target
        tabBar.querySelectorAll('[data-stab]').forEach((b) => {
          b.classList.toggle('is-active', b === btn)
        })
        if (target === 'users') {
          body.style.display = 'none'
          userPane.hidden = false
          renderUserMgmtPane(userPane)
          void loadUsersList(userPane)
        } else {
          userPane.hidden = true
          body.style.display = 'flex'
        }
      })
    })
  }

  async function hydrate() {
    try {
      const [meRes, screensRes] = await Promise.all([
        fetch('/api/me'),
        fetch('/api/screens'),
      ])
      if (!meRes.ok) return
      shellState.user = await meRes.json()
      shellState.screens = screensRes.ok ? await screensRes.json() : []
      shellState.hydrated = true

      if (shellState.screens.length === 0) {
        activeScreenId = ''
        localStorage.removeItem(SCREEN_KEY)
        renderEmptyState()
        return
      }

      if (!activeScreenId) {
        const homeId = String(shellState.screens[0].id)
        activeScreenId = homeId
        localStorage.setItem(SCREEN_KEY, homeId)
        const nextUrl = new URL(window.location.href)
        nextUrl.searchParams.set('screen', homeId)
        window.history.replaceState({}, '', nextUrl.toString())
      } else {
        const valid = shellState.screens.some((s) => String(s.id) === String(activeScreenId))
        if (!valid) {
          const fallbackId = String(shellState.screens[0].id)
          localStorage.setItem(SCREEN_KEY, fallbackId)
          window.location.replace(`/?screen=${encodeURIComponent(fallbackId)}`)
          return
        }
      }

      ensureHeaderControls()
      ensureBlankScreenCta()
      enhanceSettingsModal()
      if (shellState.drawerOpen) renderDrawerContent()
    } catch (err) {
      console.error('[screen-auth-shell] hydrate failed:', err)
    }
  }

  function startUiObserver() {
    injectStyles()
    const observer = new MutationObserver(() => {
      ensureHeaderControls()
      if (shellState.hydrated) {
        ensureBlankScreenCta()
        enhanceSettingsModal()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    ensureHeaderControls()
    void hydrate()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startUiObserver, { once: true })
  } else {
    startUiObserver()
  }
})()

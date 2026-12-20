(() => {
  'use strict'

  const ACCESS_KEY = 'welding_access_token'
  const REFRESH_KEY = 'welding_refresh_token'
  const SCREEN_KEY = 'welding_active_screen_id'

  const form = document.getElementById('login-form')
  const accountInput = document.getElementById('login-account')
  const passwordInput = document.getElementById('login-password')
  const toggleBtn = document.getElementById('toggle-password')
  const errorBox = document.getElementById('login-error')
  const submitBtn = document.getElementById('login-submit')
  const btnText = submitBtn?.querySelector('.btn-text')
  const btnSpinner = submitBtn?.querySelector('.btn-spinner')

  function showError(msg) {
    if (!errorBox) return
    errorBox.textContent = msg
    errorBox.hidden = !msg
  }

  function setLoading(loading) {
    if (!submitBtn) return
    submitBtn.disabled = loading
    if (btnText) btnText.textContent = loading ? '登录中...' : '登 录'
    if (btnSpinner) btnSpinner.hidden = !loading
  }

  async function redirectToAuthorizedScreen(token) {
    try {
      const res = await fetch('/api/screens', {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.ok) {
        const screens = await res.json()
        if (Array.isArray(screens) && screens.length > 0) {
          const saved = Number(localStorage.getItem(SCREEN_KEY) || 0)
          const target = screens.find((s) => s.id === saved) || screens[0]
          localStorage.setItem(SCREEN_KEY, String(target.id))
          window.location.replace(`/?screen=${encodeURIComponent(target.id)}`)
          return
        }
      }
    } catch {
      // Fallback to root and let screen-auth-shell handle empty state
    }
    window.location.replace('/')
  }

  // Already signed in? Skip login screen automatically.
  const existingToken = localStorage.getItem(ACCESS_KEY)
  if (existingToken) {
    fetch('/api/me', { headers: { Authorization: `Bearer ${existingToken}` } })
      .then((res) => {
        if (res.ok) {
          return redirectToAuthorizedScreen(existingToken)
        }
        localStorage.removeItem(ACCESS_KEY)
        localStorage.removeItem(REFRESH_KEY)
      })
      .catch(() => {})
  }

  toggleBtn?.addEventListener('click', () => {
    if (!passwordInput) return
    const isPwd = passwordInput.type === 'password'
    passwordInput.type = isPwd ? 'text' : 'password'
  })

  form?.addEventListener('submit', async (event) => {
    event.preventDefault()
    showError('')

    const account = (accountInput?.value || '').trim()
    const password = passwordInput?.value || ''
    if (!account || !password) {
      showError('请输入账号和密码')
      return
    }

    setLoading(true)
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, password }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        showError(data.detail || '账号或密码错误')
        return
      }
      if (!data.access_token) {
        showError('登录响应缺少访问令牌')
        return
      }
      localStorage.setItem(ACCESS_KEY, data.access_token)
      if (data.refresh_token) localStorage.setItem(REFRESH_KEY, data.refresh_token)
      await redirectToAuthorizedScreen(data.access_token)
    } catch {
      showError('网络错误，请检查服务是否正常')
    } finally {
      setLoading(false)
    }
  })
})()

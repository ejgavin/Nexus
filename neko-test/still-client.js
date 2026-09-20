export class StillClient {
  #base
  #token = ''

  constructor(baseURL) {
    this.#base = baseURL.replace(/\/$/, '')
  }

  async #request(path, options = {}) {
    const headers = new Headers(options.headers)
    headers.set('X-Still-Client', 'web-v1')
    if (options.body !== undefined) headers.set('Content-Type', 'application/json')
    if (this.#token) headers.set('Authorization', `Bearer ${this.#token}`)

    const response = await fetch(`${this.#base}/api/v1/${path}`, {
      ...options,
      headers,
      credentials: 'omit',
      cache: 'no-store',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(body.error?.message || `Request failed (${response.status}).`)
      error.code = body.error?.code || 'request_failed'
      throw error
    }
    return body
  }

  async authenticate(action, username, password) {
    const result = await this.#request(`auth/${action}`, { method: 'POST', body: { username, password } })
    this.#token = result.access_token
    return result
  }

  status() { return this.#request('session') }
  join() { return this.#request('session/join', { method: 'POST', body: {} }) }
  leave() { return this.#request('session/leave', { method: 'POST', body: {} }) }
  deleteData(password, confirmation) {
    return this.#request('profile/data', { method: 'POST', body: { password, confirmation } })
  }

  async embed(iframe) {
    const result = await this.#request('embed-ticket', { method: 'POST', body: {} })
    iframe.referrerPolicy = 'no-referrer'
    iframe.src = result.embed_url
  }

  async logout() {
    try {
      if (this.#token) await this.#request('auth/logout', { method: 'POST', body: {} })
    } finally {
      this.#token = ''
    }
  }
}

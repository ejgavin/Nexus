import { StillClient } from './still-client.js'

const SERVER = 'https://neko-test.versioning.org'
const client = new StillClient(SERVER)
const $ = id => document.getElementById(id)
const gate = $('gate')
const form = $('auth-form')
const queue = $('queue')
const message = $('message')
const frame = $('browser')
const session = $('session')
const account = $('account')
let action = 'login'
let cancelled = false
let timerID = 0

function setAction(next) {
  action = next
  const signup = next === 'signup'
  $('login-tab').classList.toggle('active', !signup)
  $('signup-tab').classList.toggle('active', signup)
  $('login-tab').setAttribute('aria-selected', String(!signup))
  $('signup-tab').setAttribute('aria-selected', String(signup))
  $('password').autocomplete = signup ? 'new-password' : 'current-password'
  $('password-help').hidden = !signup
  $('submit').textContent = signup ? 'Create account and join' : 'Log in and join'
  message.textContent = ''
}

function showQueue(title, detail) {
  form.hidden = true
  account.hidden = true
  queue.hidden = false
  $('queue-title').textContent = title
  $('queue-message').textContent = detail
}

function showForm(error = '') {
  queue.hidden = true
  account.hidden = true
  form.hidden = false
  message.textContent = error
  $('submit').disabled = false
}

function showAccount(note = '') {
  form.hidden = true
  queue.hidden = true
  account.hidden = false
  message.textContent = note
}

function startTimer(expiresAt) {
  const deadline = new Date(expiresAt).getTime()
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    const minutes = String(Math.floor(remaining / 60)).padStart(2, '0')
    const seconds = String(remaining % 60).padStart(2, '0')
    $('timer').textContent = `${minutes}:${seconds}`
    if (!remaining) endSession()
  }
  tick()
  timerID = window.setInterval(tick, 1000)
}

async function waitForSlot() {
  await client.join()
  for (;;) {
    if (cancelled) throw new Error('Cancelled.')
    const status = await client.status()
    if (status.state === 'active') return status
    if (status.state === 'queued') {
      showQueue('You are in the queue', `Position ${status.position}. This page will open automatically.`)
    } else {
      showQueue('Starting your profile', 'Loading your saved browser data…')
    }
    await new Promise(resolve => window.setTimeout(resolve, 750))
  }
}

async function openSession(status) {
  showQueue('Opening browser', 'Creating a one-time secure connection…')
  await client.embed(frame)
  gate.hidden = true
  session.hidden = false
  startTimer(status.expires_at)
}

async function endSession() {
  window.clearInterval(timerID)
  timerID = 0
  frame.src = 'about:blank'
  session.hidden = true
  gate.hidden = false
  try { await client.leave() } catch (_) {}
  $('password').value = ''
  showAccount('Session ended. You are still signed in.')
}

$('login-tab').addEventListener('click', () => setAction('login'))
$('signup-tab').addEventListener('click', () => setAction('signup'))
$('cancel').addEventListener('click', async () => {
  cancelled = true
  try { await client.leave() } catch (_) {}
  showForm('Queue cancelled.')
})
$('end').addEventListener('click', () => endSession())
$('start').addEventListener('click', async () => {
  try {
    cancelled = false
    showQueue('Joining queue', 'Checking for an available slot…')
    const status = await waitForSlot()
    await openSession(status)
  } catch (error) {
    showAccount(error.message)
  }
})
$('logout').addEventListener('click', async () => {
  try { await client.logout() } catch (_) {}
  showForm('Logged out.')
})

const deleteDialog = $('delete-dialog')
$('delete-data').addEventListener('click', () => {
  $('delete-password').value = ''
  $('delete-confirmation').value = ''
  $('delete-error').textContent = ''
  deleteDialog.showModal()
})
$('delete-cancel').addEventListener('click', () => deleteDialog.close())
$('delete-form').addEventListener('submit', async event => {
  event.preventDefault()
  try {
    await client.deleteData($('delete-password').value, $('delete-confirmation').value)
    deleteDialog.close()
    showAccount('Browser data deleted. Your next session will start with a clean profile.')
  } catch (error) {
    $('delete-error').textContent = error.message
  }
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  cancelled = false
  message.textContent = ''
  $('submit').disabled = true
  try {
    showQueue(action === 'signup' ? 'Creating account' : 'Signing in', 'Connecting securely…')
    await client.authenticate(action, $('username').value.trim(), $('password').value)
    $('password').value = ''
    const status = await waitForSlot()
    await openSession(status)
  } catch (error) {
    if (error.message !== 'Cancelled.') showForm(error.message)
  }
})

setAction('login')

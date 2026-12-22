import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gatewayStatus } from './catalog.mjs'

async function checkActivity() {
  const file = join(homedir(), '.gemini-web-bridge/config.json')
  const { port, token } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('Invalid gateway configuration.')
  }

  const assumeIdle = process.env.ASSUME_IDLE === '1'
  const rollback = process.argv[2] === '--rollback'
  let status
  try {
    status = await gatewayStatus('http://127.0.0.1:' + port + '/v1', token)
  } catch (error) {
    if (rollback && assumeIdle && error.cause?.code === 'ECONNREFUSED') return
    throw error
  }

  if (status?.active > 0 || status?.waiting > 0) {
    throw new Error('Gateway busy. Finish active and waiting requests, then retry the update.')
  }
  if (status?.active !== 0 && !assumeIdle) {
    throw new Error('Older gateway cannot report active requests. Once all tasks finish, retry with ASSUME_IDLE=1.')
  }
}

try {
  await checkActivity()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

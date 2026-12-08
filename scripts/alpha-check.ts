/**
 * Diagnóstico de transparência: mede quanto alpha o GIF de origem tem
 * e quanto sobra na figurinha gerada. Revela se o pipeline perde alpha.
 *
 * Uso: npx tsx scripts/alpha-check.ts [url-do-tenor]
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchMediaFromUrl } from '../src/link.js'
import { convertToSticker } from '../src/sticker.js'

const DEFAULT_URL =
  'https://tenor.com/view/goodnight-good-night-stars-moon-cmpbycosart-cmp-sticker-gif-3837312494808775033'

function bytes(cmd: string, args: string[], timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => chunks.push(d))
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')) }, timeoutMs)
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`${cmd} código ${code}: ${stderr.split('\n').slice(-3).join(' | ')}`))
    })
  })
}

/** Fração de pixels (do 1º frame) com alpha < 50% — via alphaextract → rawvideo. */
async function alphaCoverage(file: string): Promise<{ pct: number; pixFmt: string } | null> {
  try {
    const pixFmt = (
      await bytes('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', file,
      ])
    ).toString().trim()

    const raw = await bytes('ffmpeg', [
      '-v', 'error', '-i', file, '-vf', 'alphaextract',
      '-frames:v', '1', '-f', 'rawvideo', '-',
    ])
    let transparentes = 0
    for (const byte of raw) {
      if (byte < 128) transparentes += 1
    }
    return { pct: (transparentes / raw.length) * 100, pixFmt }
  } catch {
    return null // sem canal alpha
  }
}

async function main(): Promise<void> {
  const alvo = process.argv[2] ?? DEFAULT_URL
  const ehArquivo = !alvo.startsWith('http')

  let midia: { buffer: Buffer; mime: string }
  if (ehArquivo) {
    const { readFile } = await import('node:fs/promises')
    const buffer = await readFile(alvo)
    const mime = alvo.endsWith('.gif') ? 'image/gif' : alvo.endsWith('.mp4') ? 'video/mp4' : 'image/webp'
    midia = { buffer, mime }
    console.log(`Arquivo local: ${alvo}\n`)
  } else {
    console.log(`Origem: ${alvo}\n`)
    midia = await fetchMediaFromUrl(alvo)
  }
  console.log(`mídia baixada: ${midia.mime}, ${(midia.buffer.length / 1024).toFixed(0)} KB`)

  const dir = await mkdtemp(join(tmpdir(), 'sticker-alpha-'))
  try {
    const src = join(dir, `in.${midia.mime === 'image/gif' ? 'gif' : midia.mime === 'video/mp4' ? 'mp4' : 'webp'}`)
    await writeFile(src, midia.buffer)

    const antes = await alphaCoverage(src)
    console.log(
      antes
        ? `ANTES  da conversão: ${antes.pct.toFixed(1)}% de pixels transparentes (pix_fmt=${antes.pixFmt})`
        : 'ANTES  da conversão: SEM canal alpha (fundo sólido na origem!)',
    )

    const sticker = await convertToSticker({ buffer: midia.buffer, mime: midia.mime })
    console.log(`figurinha gerada: ${sticker.animated ? 'animada' : 'estática'}, ${(sticker.buffer.length / 1024).toFixed(0)} KB${sticker.fundoRemovido ? ' [fundo removido!]' : ''}`)
    await writeFile('/tmp/opencode/sticker-out.webp', sticker.buffer)
    console.log('salvo em /tmp/opencode/sticker-out.webp (p/ inspeção visual)')

    const dst = join(dir, 'out.webp')
    await writeFile(dst, sticker.buffer)
    const depois = await alphaCoverage(dst)
    console.log(
      depois
        ? `DEPOIS da conversão: ${depois.pct.toFixed(1)}% de pixels transparentes (pix_fmt=${depois.pixFmt})`
        : 'DEPOIS da conversão: SEM canal alpha (transparência PERDIDA!)',
    )

    if (antes && antes.pct > 1 && (!depois || depois.pct < 0.5)) {
      console.log('\n🔴 VEREDITO: a origem é transparente, mas o pipeline PERDEU o alpha.')
    } else if (!antes || antes.pct <= 1) {
      console.log('\n🟡 VEREDITO: a ORIGEM não tem transparência (fundo pintado, provavelmente branco).')
    } else {
      console.log('\n🟢 VEREDITO: o pipeline preservou a transparência da origem.')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

/**
 * Download de mídia a partir de links:
 * - Tenor (página de view → raspa a URL do GIF; ou URL direta de mídia)
 * - URLs diretas de imagem/vídeo (.gif/.mp4/.webm/...)
 * - Qualquer outro site via yt-dlp (YouTube, TikTok, Twitter, etc.)
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface MediaDownload {
  buffer: Buffer
  mime: string
  /** De onde veio o arquivo (p/ logs e mensagens de erro). */
  origem: string
}

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const MAX_DIRECT_BYTES = 30 * 1024 * 1024

/** Baixa a mídia de um link (Tenor, URL direta ou yt-dlp). */
export async function fetchMediaFromUrl(
  rawUrl: string,
  opts: { comAudio?: boolean } = {},
): Promise<MediaDownload> {
  const url = rawUrl.trim().replace(/[).,]+$/, '')

  if (/tenor\.com/i.test(url)) {
    return downloadTenor(url)
  }

  const mimeDireto = mimePorExtensao(url)
  if (mimeDireto) {
    const { buffer, mime } = await fetchBuffer(url)
    return { buffer, mime, origem: 'link direto' }
  }

  return downloadComYtDlp(url, opts.comAudio !== false)
}

async function fetchBuffer(url: string): Promise<{ buffer: Buffer; mime: string }> {
  const res = await fetch(url, {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(30_000),
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar ${url}`)

  const mime = (res.headers.get('content-type') ?? '').split(';')[0].trim()
  if (mime.startsWith('text/')) {
    throw new Error('a URL não aponta para um arquivo de mídia')
  }

  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length === 0) throw new Error('arquivo vazio')
  if (buffer.length > MAX_DIRECT_BYTES) throw new Error('arquivo grande demais (>30 MB)')
  return { buffer, mime: mime || 'application/octet-stream' }
}

async function downloadTenor(url: string): Promise<MediaDownload> {
  // Já é a mídia direta (media.tenor.com/.../algo.gif)?
  if (/(?:media\d*|c)\.tenor\.com/i.test(url) && /\/[^/]+\.(?:gif|mp4|webp)(?:$|\?)/i.test(url)) {
    const { buffer, mime } = await fetchBuffer(url)
    return { buffer, mime, origem: 'tenor (direto)' }
  }

  // Página de visualização → descobre a URL da mídia no HTML.
  const res = await fetch(url, {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(30_000),
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} na página do Tenor`)

  // Normaliza barras escapadas de blocos JSON embutidos ("https:\/\/...").
  const html = (await res.text()).replace(/\\u002f/gi, '/').replace(/\\\//g, '/')

  const mediaUrl =
    html.match(/"contentUrl"\s*:\s*"(https:\/\/(?:media\d*|c)\.tenor\.com\/[^"]+\.(?:gif|mp4|webp))"/i)?.[1] ??
    html.match(/content="(https:\/\/(?:media\d*|c)\.tenor\.com\/[^"]+\.(?:gif|mp4|webp))"/i)?.[1] ??
    html.match(/https:\/\/(?:media\d*|c)\.tenor\.com\/[A-Za-z0-9/_.-]+\.(?:gif|mp4|webp)/i)?.[0]

  if (!mediaUrl) throw new Error('não achei o GIF nessa página do Tenor')

  const { buffer, mime } = await fetchBuffer(mediaUrl)
  return { buffer, mime, origem: 'tenor' }
}

async function downloadComYtDlp(url: string, comAudio = true): Promise<MediaDownload> {
  // Confere se o binário existe antes de tudo (erro amigável).
  try {
    await run('yt-dlp', ['--version'], 15_000)
  } catch (err) {
    throw new Error(
      err instanceof Error && err.message.includes('não encontrado')
        ? 'yt-dlp não está instalado (necessário para links de vídeo)'
        : `yt-dlp falhou: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const dir = await mkdtemp(join(tmpdir(), 'sticker-link-'))
  const out = join(dir, 'midia.%(ext)s')
  // Quando comAudio=true, baixa vídeo+áudio e faz mux em MP4 para gerar figurinha com som.
  const formatSelector = comAudio
    ? 'bv*[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/bv*[height<=720]+ba/b[height<=720]/b'
    : 'bv*[vcodec^=avc1][height<=720]/b[height<=720]/bv*[height<=720]/bv*'
  const base = [
    '--no-playlist',
    '--no-warnings',
    '--socket-timeout', '20',
    '-f', formatSelector,
    ...(comAudio ? ['--merge-output-format', 'mp4'] : []),
  ]
  // 1ª tentativa: só os primeiros ~6s (rápido). 2ª: arquivo completo, limitado.
  const tentativas: string[][] = [
    [...base, '--download-sections', '*0-6', '-o', out, url],
    [...base, '--max-filesize', '80M', '-o', out, url],
  ]

  try {
    let ultimoErro: Error | undefined
    for (const args of tentativas) {
      try {
        await run('yt-dlp', args, 120_000)
        const arquivos = (await readdir(dir)).filter(
          (f) => !f.endsWith('.part') && !f.endsWith('.ytdl'),
        )
        const arquivo = arquivos[0]
        if (!arquivo) throw new Error('yt-dlp não gerou arquivo')
        const buffer = await readFile(join(dir, arquivo))
        const ext = arquivo.split('.').pop()?.toLowerCase() ?? 'mp4'
        const mime =
          ext === 'gif' ? 'image/gif' :
          ext === 'webm' ? 'video/webm' :
          ext === 'mp4' || ext === 'mov' ? 'video/mp4' :
          'video/mp4'
        return { buffer, mime, origem: 'yt-dlp' }
      } catch (err) {
        ultimoErro = err instanceof Error ? err : new Error(String(err))
      }
    }
    throw ultimoErro ?? new Error('falha no yt-dlp')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] })

    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-4000)
    })

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${cmd} demorou demais (timeout ${timeoutMs / 1000}s)`))
    }, timeoutMs)

    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(
        err.code === 'ENOENT'
          ? new Error(`${cmd} não encontrado no PATH`)
          : err,
      )
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve()
      } else {
        const tail = stderr.split('\n').filter(Boolean).slice(-4).join(' | ')
        reject(new Error(`${cmd} saiu com código ${code}: ${tail}`))
      }
    })
  })
}

function mimePorExtensao(url: string): string | null {
  const caminho = url.split('?')[0].toLowerCase()
  if (caminho.endsWith('.gif')) return 'image/gif'
  if (caminho.endsWith('.mp4')) return 'video/mp4'
  if (caminho.endsWith('.webm')) return 'video/webm'
  if (caminho.endsWith('.webp')) return 'image/webp'
  if (caminho.endsWith('.png')) return 'image/png'
  if (caminho.endsWith('.jpg') || caminho.endsWith('.jpeg')) return 'image/jpeg'
  return null
}

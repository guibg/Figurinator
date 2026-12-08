import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Dimensão obrigatória das figurinhas do WhatsApp. */
const SIZE = 512
/** Bytes por frame em RGBA (512x512x4) — formato intermediário do flood fill. */
const FRAME_BYTES = SIZE * SIZE * 4
/** Duração máxima (em segundos) de uma figurinha animada. */
const MAX_DURATION = Number(process.env.STICKER_MAX_DURATION ?? 6)
/** Duração máxima (em segundos) para áudio avulso anexado a imagem/figurinha. */
const MAX_AUDIO_DURATION = Number(process.env.STICKER_MAX_AUDIO_DURATION ?? 10)
/** Limites de tamanho documentados pelo WhatsApp. */
const STATIC_MAX_BYTES = 100 * 1024
const ANIMATED_MAX_BYTES = 500 * 1024
/** Limite conservador de tamanho do áudio Ogg/Opus da figurinha (~900 KB). */
const AUDIO_MAX_BYTES = 900 * 1024
/** Remoção de fundo claro pintado: auto (padrão) = só quando detectado; on = força; off = nunca. */
const WHITE_KEY_MODE = (process.env.STICKER_WHITE_KEY ?? 'auto') as 'auto' | 'on' | 'off'
/** Luminância mínima da cor dominante para considerar fundo claro. */
const LIMIAR_LUMINANCIA = 200
/** Fração mínima do quadro que a cor dominante deve ocupar (0–1). */
const LIMIAR_SHARE = 0.18
/**
 * Distância máxima (0–255, por canal) de um pixel em relação à cor de fundo
 * para ser removido pelo flood fill — sujeitos de memes recortados ficam intactos.
 */
const TOLERANCIA_FUNDO = 48

export interface StickerInput {
  buffer: Buffer
  mime: string
}

export interface StickerOptions {
  /** Look preto & branco dramático (noir): dessatura + contraste + vinheta + grain, quadro inteiro. */
  pretoEBranco?: boolean
  /** Extrai o áudio do vídeo para gerar figurinha com som (padrão: true). Use false para silenciar. */
  comAudio?: boolean
}

export interface StickerAudio {
  buffer: Buffer
  durationMs: number
}

export interface StickerOutput {
  buffer: Buffer
  animated: boolean
  /** Áudio Ogg/Opus extraído da mídia (quando o vídeo tem faixa de áudio e comAudio !== false). */
  audio?: StickerAudio
  /** true quando nenhuma tentativa coube no limite e a mais comprimida foi usada. */
  oversized?: boolean
  /** true quando o fundo claro pintado foi removido (flood fill a partir das bordas). */
  fundoRemovido?: boolean
}

interface Attempt {
  quality: number
  fps?: number
  duration?: number
}

/** Do mais bonito para o mais comprimido (estáticas). */
const STATIC_ATTEMPTS: Attempt[] = [
  { quality: 85 },
  { quality: 70 },
  { quality: 55 },
  { quality: 40 },
  { quality: 25 },
]

/** Do mais bonito para o mais comprimido (animadas). As duas últimas cortam o vídeo. */
const ANIMATED_ATTEMPTS: Attempt[] = [
  { quality: 80, fps: 20, duration: MAX_DURATION },
  { quality: 65, fps: 15, duration: MAX_DURATION },
  { quality: 50, fps: 15, duration: MAX_DURATION },
  { quality: 35, fps: 12, duration: MAX_DURATION },
  { quality: 20, fps: 10, duration: MAX_DURATION },
  { quality: 20, fps: 10, duration: 3 },
]

/**
 * Converte imagem/GIF/vídeo em figurinha WebP 512x512 dentro dos limites do WhatsApp.
 * Estáticas ficam com até 100 KB; animadas com até 500 KB. Quando a origem tem
 * fundo claro pintado (ex.: GIF do Tenor), o fundo é removido (flood fill).
 */
export async function convertToSticker(
  input: StickerInput,
  opts: StickerOptions = {},
): Promise<StickerOutput> {
  const animated =
    input.mime.startsWith('video/') ||
    input.mime === 'image/gif' ||
    (input.mime === 'image/webp' && isAnimatedWebp(input.buffer))
  const pbn = Boolean(opts.pretoEBranco)

  const dir = await mkdtemp(join(tmpdir(), 'sticker-bot-'))
  const src = join(dir, `in.${extensionForMime(input.mime)}`)
  const dst = join(dir, 'out.webp')

  try {
    await writeFile(src, input.buffer)

    // No modo P&B a mídia inteira vira a arte (estilo noir, sem recorte).
    let corFundo: string | null = null

    if (!pbn) {
      // Se a origem JÁ tem transparência real, não mexe em nada.
      const jaTransparente = await jaTemTransparenciaReal(src)

      // Cor do fundo claro pintado, detectada pela cor dominante do 1º frame.
      corFundo =
        WHITE_KEY_MODE === 'off' || jaTransparente
          ? null
          : (await detectarFundoClaro(src))?.cor ?? (WHITE_KEY_MODE === 'on' ? '0xFFFFFF' : null)
    }
    const fundoRemovido = Boolean(corFundo)

    const attempts = animated ? ANIMATED_ATTEMPTS : STATIC_ATTEMPTS
    const limit = animated ? ANIMATED_MAX_BYTES : STATIC_MAX_BYTES
    const extrairAudio = opts.comAudio !== false && input.mime.startsWith('video/')
    let last: Buffer | undefined
    let duracaoUsada = MAX_DURATION
    let oversized = true

    for (const attempt of attempts) {
      await codificarSticker(src, dst, attempt, animated, corFundo, pbn)
      last = await readFile(dst)
      duracaoUsada = attempt.duration ?? MAX_DURATION
      if (last.length <= limit) {
        oversized = false
        break
      }
    }

    let audio: StickerAudio | undefined
    if (extrairAudio) {
      audio = await extrairAudioOpus(src, dir, duracaoUsada)
    }

    return {
      buffer: last as Buffer,
      animated,
      ...(audio ? { audio } : {}),
      ...(oversized ? { oversized: true } : {}),
      fundoRemovido,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Converte um arquivo de áudio avulso (ex.: nota de voz ou MP3) em Ogg/Opus
 * mono 48 kHz pronto para ser embutido em uma figurinha com som.
 */
export async function convertAudioToOpus(
  buffer: Buffer,
  mime: string,
  maxDurationSec = MAX_AUDIO_DURATION,
): Promise<StickerAudio> {
  const dir = await mkdtemp(join(tmpdir(), 'sticker-audio-'))
  const src = join(dir, `in.${extensionForMime(mime)}`)
  try {
    await writeFile(src, buffer)
    const audio = await extrairAudioOpus(src, dir, maxDurationSec)
    if (!audio) throw new Error('não encontrei faixa de áudio válida nesse arquivo')
    return audio
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Extrai a primeira faixa de áudio de `src` para Ogg/Opus mono 48 kHz (formato
 * exigido pelo WhatsApp para figurinhas com som). Retorna undefined se não houver áudio.
 */
async function extrairAudioOpus(
  src: string,
  dir: string,
  maxDurationSec: number,
): Promise<StickerAudio | undefined> {
  if (!(await temFaixaDeAudio(src))) return undefined

  const dst = join(dir, 'audio.ogg')
  const bitrates = ['64k', '32k', '24k']
  let audioBuf: Buffer | undefined

  for (const bitrate of bitrates) {
    await runFfmpeg([
      '-y', '-v', 'error',
      '-i', src,
      '-t', String(maxDurationSec),
      '-vn', '-map', '0:a:0',
      '-c:a', 'libopus',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', bitrate,
      '-application', 'audio',
      '-avoid_negative_ts', 'make_zero',
      '-f', 'ogg',
      dst,
    ])
    audioBuf = await readFile(dst)
    if (audioBuf.length <= AUDIO_MAX_BYTES) break
  }

  if (!audioBuf || audioBuf.length === 0) return undefined
  const durationMs = await medirDuracaoMs(dst, Math.round(maxDurationSec * 1000))
  return { buffer: audioBuf, durationMs }
}

/** true se o arquivo possui ao menos uma faixa de áudio (via ffprobe). */
async function temFaixaDeAudio(src: string): Promise<boolean> {
  try {
    const out = await runCommandStdout('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      src,
    ])
    return out.trim().length > 0
  } catch {
    return false
  }
}

/** Mede a duração (em ms) de um arquivo de mídia via ffprobe. */
async function medirDuracaoMs(file: string, fallbackMs: number): Promise<number> {
  try {
    const out = await runCommandStdout('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      file,
    ])
    const sec = Number.parseFloat(out.trim())
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000)
  } catch {
    // usa fallback
  }
  return fallbackMs
}

function runCommandStdout(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`${cmd} código ${code}: ${err.trim()}`))
    })
  })
}

/** true se o buffer é um WebP animado (contém o chunk ANIM). */
export function isAnimatedWebp(buffer: Buffer): boolean {
  if (buffer.length < 16) return false
  if (buffer.toString('latin1', 0, 4) !== 'RIFF') return false
  if (buffer.toString('latin1', 8, 12) !== 'WEBP') return false
  return buffer.indexOf('ANIM', 12) !== -1
}

/**
 * Decodifica os frames (recorte 6s + fps + escala + pad), aplica flood fill de
 * remoção de fundo (se corFundo definido) e codifica em WebP.
 */
async function codificarSticker(
  src: string,
  dst: string,
  attempt: Attempt,
  animated: boolean,
  corFundo: string | null,
  pretoEBranco: boolean,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sticker-frames-'))
  const rawBruto = join(dir, 'frames.raw')
  const rawFinal = join(dir, 'frames-flood.raw')

  const filters: string[] = []
  if (animated && attempt.fps) filters.push(`fps=${attempt.fps}`)
  filters.push(`scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease`)
  filters.push('format=yuva420p')
  // No P&B as barras são pretas sólidas (look cinema noir, quadro opaco).
  filters.push(`pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=${pretoEBranco ? 'black' : 'black@0.0'}`)
  if (pretoEBranco) {
    // Look noir: dessatura, contraste forte, vinheta nas bordas e grain de filme.
    filters.push('hue=s=0')
    filters.push('eq=contrast=1.28:brightness=-0.03')
    filters.push('vignette=PI/4')
    filters.push('noise=alls=7:allf=t')
  }
  filters.push('format=rgba')

  const decodeArgs = ['-y', '-v', 'error', '-i', src]
  if (animated && attempt.duration) decodeArgs.push('-t', String(attempt.duration))
  decodeArgs.push('-vf', filters.join(','), '-f', 'rawvideo', rawBruto)

  const encodeArgs = [
    '-y', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${SIZE}x${SIZE}`,
    '-framerate', String(attempt.fps ?? 25),
    '-i', rawFinal,
    // libwebp_anim: usa a API de animação do libwebp (dispose/blending corretos
    // por frame). O libwebp simples escreve a animação com blending sobre o
    // frame anterior — transparência vira "motion trail" no WhatsApp.
    '-c:v', 'libwebp_anim', '-q:v', String(attempt.quality),
    '-compression_level', '4', '-loop', '0', '-an', '-map_metadata', '-1',
    dst,
  ]

  try {
    await runFfmpeg(decodeArgs)
    const ref = refRGB(corFundo)
    if (ref) {
      const bruto = await readFile(rawBruto)
      const frames = Math.max(1, Math.floor(bruto.length / FRAME_BYTES))
      for (let i = 0; i < frames; i += 1) {
        const frame = bruto.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)
        aplicarFloodFill(frame, ref)
        limparRuidos(frame)
      }
      await writeFile(rawFinal, bruto)
      await runFfmpeg(encodeArgs)
    } else {
      const directEncodeArgs = encodeArgs.map((arg) => (arg === rawFinal ? rawBruto : arg))
      await runFfmpeg(directEncodeArgs)
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Converte '0xRRGGBB' em [r, g, b]. */
function refRGB(cor: string | null): [number, number, number] | null {
  if (!cor) return null
  const n = Number.parseInt(cor.replace('0x', ''), 16)
  if (!Number.isFinite(n)) return null
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

/**
 * Flood fill a partir das bordas do quadro: remove (alpha=0) os pixels
 * conectados às bordas cuja cor esteja perto da cor de fundo. Conteúdo do
 * sujeito (mesmo claro) não conectado ao fundo permanece intacto. O anel
 * transparente do pad é atravessado pelo flood (alpha < 32 = passagem livre).
 */
function aplicarFloodFill(frame: Buffer, ref: [number, number, number]): void {
  const remover = (x: number, y: number): boolean => {
    const off = (y * SIZE + x) * 4
    if (frame[off + 3] < 32) return true
    const dr = Math.abs(frame[off] - ref[0])
    const dg = Math.abs(frame[off + 1] - ref[1])
    const db = Math.abs(frame[off + 2] - ref[2])
    return Math.max(dr, dg, db) <= TOLERANCIA_FUNDO
  }

  const visitado = new Uint8Array(SIZE * SIZE)
  const fila = new Int32Array(SIZE * SIZE)
  let inicio = 0
  let fim = 0

  const empurrar = (x: number, y: number): void => {
    const idx = y * SIZE + x
    if (visitado[idx]) return
    visitado[idx] = 1
    if (!remover(x, y)) return
    frame[idx * 4 + 3] = 0
    fila[fim++] = idx
  }

  for (let x = 0; x < SIZE; x += 1) {
    empurrar(x, 0)
    empurrar(x, SIZE - 1)
  }
  for (let y = 0; y < SIZE; y += 1) {
    empurrar(0, y)
    empurrar(SIZE - 1, y)
  }

  while (inicio < fim) {
    const idx = fila[inicio++]
    const x = idx % SIZE
    const y = Math.floor(idx / SIZE)
    if (x > 0) empurrar(x - 1, y)
    if (x < SIZE - 1) empurrar(x + 1, y)
    if (y > 0) empurrar(x, y - 1)
    if (y < SIZE - 1) empurrar(x, y + 1)
  }
}

/** Tamanho máximo (em pixels) de um componente opaco solto para ser lixo. */
const MINIMO_COMPONENTE = 48

/**
 * Remove componentes opacos minúsculos e desconectados (crumbs de
 * dithering/antialiasing do GIF que o flood fill não alcança), preservando
 * detalhes legítimos do desenho.
 */
function limparRuidos(frame: Buffer): void {
  const visitado = new Uint8Array(SIZE * SIZE)
  const fila = new Int32Array(SIZE * SIZE)
  const componente: number[] = []

  for (let inicial = 0; inicial < SIZE * SIZE; inicial += 1) {
    if (visitado[inicial] || frame[inicial * 4 + 3] === 0) {
      visitado[inicial] = 1
      continue
    }
    visitado[inicial] = 1
    fila[0] = inicial
    let inicio = 0
    let fim = 1
    componente.length = 0
    componente.push(inicial)

    while (inicio < fim) {
      const idx = fila[inicio++]
      const x = idx % SIZE
      const y = Math.floor(idx / SIZE)
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]] as const) {
        if (nx < 0 || nx >= SIZE || ny < 0 || ny >= SIZE) continue
        const vizinho = ny * SIZE + nx
        if (visitado[vizinho] || frame[vizinho * 4 + 3] === 0) continue
        visitado[vizinho] = 1
        fila[fim++] = vizinho
        componente.push(vizinho)
      }
    }

    if (componente.length < MINIMO_COMPONENTE) {
      for (const idx of componente) frame[idx * 4 + 3] = 0
    }
  }
}

/**
 * Detecta fundo claro *pintado* (sem transparência real) pela COR DOMINANTE
 * do 1º frame — funciona também com memes recortados, onde o sujeito
 * atravessa as bordas. Regra: a cor mais comum do quadro (histograma com
 * bucket de 4 bits por canal) precisa ser clara e ocupar uma fatia
 * significativa do quadro.
 */
/**
 * true se a origem JÁ tem transparência real (≥2% de pixels com alpha < 50%
 * no 1º frame) — nesse caso o fundo já é transparente e a remoção é ignorada.
 */
async function jaTemTransparenciaReal(src: string): Promise<boolean> {
  try {
    const raw = await ffmpegRaw([
      '-v', 'error', '-i', src, '-vf', 'alphaextract',
      '-frames:v', '1', '-f', 'rawvideo', '-',
    ])
    if (raw.length === 0) return false
    let transparentes = 0
    for (const byte of raw) {
      if (byte < 128) transparentes += 1
    }
    return transparentes / raw.length > 0.02
  } catch {
    return false // sem canal alpha na origem
  }
}

async function detectarFundoClaro(src: string): Promise<{ cor: string } | null> {
  try {
    const raw = await ffmpegRaw([
      '-v', 'error', '-i', src, '-vf', 'scale=64:64',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ])
    const pixels = Math.floor(raw.length / 3)
    if (pixels === 0) return null

    const contagem = new Map<string, number>()
    const soma = new Map<string, [number, number, number]>()
    for (let i = 0; i < pixels; i += 1) {
      const r = raw[i * 3]
      const g = raw[i * 3 + 1]
      const b = raw[i * 3 + 2]
      const chave = `${r >> 4},${g >> 4},${b >> 4}`
      contagem.set(chave, (contagem.get(chave) ?? 0) + 1)
      const acumulado = soma.get(chave) ?? [0, 0, 0]
      acumulado[0] += r
      acumulado[1] += g
      acumulado[2] += b
      soma.set(chave, acumulado)
    }

    let melhorChave = ''
    let melhorContagem = 0
    for (const [chave, n] of contagem) {
      if (n > melhorContagem) {
        melhorContagem = n
        melhorChave = chave
      }
    }

    const [rS, gS, bS] = soma.get(melhorChave) as [number, number, number]
    const r = rS / melhorContagem
    const g = gS / melhorContagem
    const b = bS / melhorContagem
    const luminancia = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const share = melhorContagem / pixels

    if (luminancia < LIMIAR_LUMINANCIA || share < LIMIAR_SHARE) return null

    const hex = `0x${Math.round(r).toString(16).padStart(2, '0')}${Math.round(g).toString(16).padStart(2, '0')}${Math.round(b).toString(16).padStart(2, '0')}`
    return { cor: hex }
  } catch {
    return null
  }
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })

    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-4000)
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new Error('ffmpeg não encontrado no PATH. Instale com: sudo apt install ffmpeg'))
      } else {
        reject(err)
      }
    })

    child.on('close', (code) => {
      if (code === 0) {
        resolve()
      } else {
        const tail = stderr.split('\n').slice(-6).join('\n')
        reject(new Error(`ffmpeg saiu com código ${code}\n${tail}`))
      }
    })
  })
}

function ffmpegRaw(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`ffmpeg código ${code}: ${stderr.split('\n').slice(-3).join(' | ')}`))
    })
  })
}

function extensionForMime(mime: string): string {
  if (mime.includes('gif')) return 'gif'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('png')) return 'png'
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg'
  if (mime.includes('webm')) return 'webm'
  if (mime.includes('mp4') || mime.includes('3gpp') || mime.includes('quicktime')) return 'mp4'
  if (mime.includes('ogg') || mime.includes('opus')) return 'ogg'
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3'
  if (mime.includes('aac') || mime.includes('m4a')) return 'm4a'
  if (mime.includes('wav')) return 'wav'
  if (mime.startsWith('video/')) return 'mp4'
  if (mime.startsWith('audio/')) return 'ogg'
  if (mime.startsWith('image/')) return 'png'
  return 'bin'
}

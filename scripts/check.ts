/**
 * Teste do pipeline de conversão (sem WhatsApp):
 * gera fixtures com ffmpeg, converte cada uma em figurinha
 * e valida formato, dimensões, animação e limites de tamanho.
 *
 * Uso: npm run check
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from 'baileys'
import {
  buildSoundStickerWrapper,
  getStickerAudio,
  installSoundStickerDecoder,
  installSoundStickerEncoder,
  SOUND_STICKER_BYTES,
} from '../src/sound-sticker.js'
import { convertToSticker, type StickerOutput } from '../src/sticker.js'

const STATIC_MAX = 100 * 1024
const ANIMATED_MAX = 500 * 1024

let failures = 0

function fail(msg: string): void {
  failures += 1
  console.error(`  ✗ ${msg}`)
}

function run(cmd: string, args: string[], captureStdout = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    if (captureStdout) child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { err += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(out)
      else reject(new Error(`${cmd} saiu com código ${code}\n${err.split('\n').slice(-6).join('\n')}`))
    })
  })
}

interface WebpInfo {
  formatOk: boolean
  width?: number
  height?: number
  animated: boolean
}

function inspectWebp(buf: Buffer): WebpInfo {
  const formatOk = buf.length > 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'

  let width: number | undefined
  let height: number | undefined
  if (formatOk && buf.indexOf('VP8X', 12) === 12) {
    // VP8X: byte 12..15 fourcc, 16..19 tamanho, 20 flags, 21..23 reservado,
    // 24..26 largura-1 (24 bits LE), 27..29 altura-1
    width = buf.readUIntLE(24, 3) + 1
    height = buf.readUIntLE(27, 3) + 1
  }
  const animated = buf.indexOf('ANIM') !== -1
  return { formatOk, width, height, animated }
}

function report(name: string, sticker: StickerOutput, maxBytes: number, expectAnimated: boolean): void {
  const info = inspectWebp(sticker.buffer)
  const kb = (sticker.buffer.length / 1024).toFixed(0)

  if (!info.formatOk) fail(`${name}: arquivo não é um WebP válido`)
  if (sticker.animated !== expectAnimated) fail(`${name}: esperava ${expectAnimated ? 'animada' : 'estática'}`)
  if (info.animated !== expectAnimated) fail(`${name}: WebP ${info.animated ? 'animado' : 'estático'} inesperado`)
  if (sticker.buffer.length > maxBytes) fail(`${name}: ${kb} KB acima do limite de ${maxBytes / 1024} KB`)
  if (info.width !== undefined && (info.width !== 512 || info.height !== 512)) {
    fail(`${name}: dimensões ${info.width}x${info.height}, esperava 512x512`)
  }

  const dims = info.width !== undefined ? `, ${info.width}x${info.height}` : ''
  console.log(`✓ ${name}: ${kb} KB${dims}, ${sticker.animated ? 'animada' : 'estática'}${sticker.oversized ? ' (OVERSIZED!)' : ''}`)
}

async function main(): Promise<void> {
  const encoders = await run('ffmpeg', ['-hide_banner', '-encoders'], true)
  if (!encoders.includes('libwebp')) {
    console.error('✗ ffmpeg sem encoder libwebp; reinstale o ffmpeg')
    process.exit(1)
  }
  if (!encoders.includes('libopus')) {
    console.error('✗ ffmpeg sem encoder libopus; reinstale o ffmpeg')
    process.exit(1)
  }
  console.log('✓ ffmpeg com libwebp e libopus')

  const dir = await mkdtemp(join(tmpdir(), 'sticker-check-'))
  try {
    const png = join(dir, 'test.png')
    const gif = join(dir, 'test.gif')
    const mp4 = join(dir, 'test.mp4')
    const mp4Audio = join(dir, 'test-audio.mp4')

    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1024x768:rate=1', '-frames:v', '1', png])
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=480x360:rate=12:duration=2', gif])
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=960x720:rate=30:duration=8', mp4])
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=480x360:rate=15:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', mp4Audio])
    console.log('✓ fixtures geradas (png 1024x768, gif 2s, mp4 8s mudo, mp4 3s c/ áudio)')

    report('PNG → estática', await convertToSticker({
      buffer: await readFile(png), mime: 'image/png',
    }), STATIC_MAX, false)

    report('GIF → animada', await convertToSticker({
      buffer: await readFile(gif), mime: 'image/gif',
    }), ANIMATED_MAX, true)

    const mp4MudoOut = await convertToSticker({
      buffer: await readFile(mp4), mime: 'video/mp4',
    })
    report('MP4 mudo → animada', mp4MudoOut, ANIMATED_MAX, true)
    if (mp4MudoOut.audio) fail('MP4 mudo: não deveria ter áudio')

    const mp4ComSomOut = await convertToSticker({
      buffer: await readFile(mp4Audio), mime: 'video/mp4',
    })
    report('MP4 c/ áudio → animada c/ som', mp4ComSomOut, ANIMATED_MAX, true)
    if (!mp4ComSomOut.audio) {
      fail('MP4 c/ áudio: não extraiu faixa Ogg/Opus')
    } else {
      const isOgg = mp4ComSomOut.audio.buffer.subarray(0, 4).toString('latin1') === 'OggS'
      if (!isOgg) fail('MP4 c/ áudio: buffer de áudio não começa com cabeçalho OggS')
      if (mp4ComSomOut.audio.durationMs < 1000) fail('MP4 c/ áudio: duração do áudio inválida')
      console.log(`  ↳ áudio Ogg/Opus: ${(mp4ComSomOut.audio.buffer.length / 1024).toFixed(1)} KB, ${(mp4ComSomOut.audio.durationMs / 1000).toFixed(1)}s`)
    }

    const mp4Silenciado = await convertToSticker(
      { buffer: await readFile(mp4Audio), mime: 'video/mp4' },
      { comAudio: false },
    )
    if (mp4Silenciado.audio) fail('MP4 comAudio=false: não deveria ter áudio')
    else console.log('✓ MP4 comAudio=false → áudio omitido corretamente')

    // Roundtrip do envelope protobuf 134 → 1 → 26 (StickerMessage) → 26 (AudioMessage)
    installSoundStickerEncoder()
    installSoundStickerDecoder()
    const fakeSticker: proto.Message.IStickerMessage = {
      mimetype: 'image/webp',
      isAnimated: true,
      width: 512,
      height: 512,
    }
    const fakeAudio: proto.Message.IAudioMessage = {
      mimetype: 'audio/ogg; codecs=opus',
      seconds: 3,
      directPath: '/v/t62.7114-24/test',
    }
    const msg: proto.IMessage & { [SOUND_STICKER_BYTES]?: Uint8Array } = {
      stickerMessage: fakeSticker,
      [SOUND_STICKER_BYTES]: buildSoundStickerWrapper(fakeSticker, fakeAudio),
    }
    const encoded = proto.Message.encode(msg).finish()
    const decoded = proto.Message.decode(encoded)
    const decodedAudio = getStickerAudio(decoded.stickerMessage)
    if (!decoded.stickerMessage?.isAnimated || decodedAudio?.mimetype !== 'audio/ogg; codecs=opus' || decodedAudio?.seconds !== 3) {
      fail('Protobuf envelope 134: roundtrip encode/decode falhou')
    } else {
      console.log('✓ Protobuf envelope 134 (encode/decode roundtrip) OK')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  if (failures > 0) {
    console.error(`\n${failures} verificação(ões) falharam`)
    process.exit(1)
  }
  console.log('\n✅ Pipeline OK — figurinhas dentro do padrão do WhatsApp')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

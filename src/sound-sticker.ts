/**
 * Envio e leitura de figurinhas com áudio (sound stickers) do WhatsApp.
 *
 * O WhatsApp representa a figurinha sonora como uma StickerMessage contendo uma
 * AudioMessage no campo 26, embrulhada em um FutureProofMessage no campo 134 de Message:
 *
 *   Message
 *    └─ 134 FutureProofMessage
 *         └─ 1 Message
 *              └─ 26 StickerMessage (WebP)
 *                   └─ 26 AudioMessage (Ogg/Opus + streamingSidecar)
 *
 * Como o WAProto do Baileys 7.0.0-rc14 ainda não declara esses campos, o módulo
 * envolve proto.Message.encode / decode para serializar e ler o envelope 134.
 */
import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  generateWAMessageFromContent,
  getMediaKeys,
  prepareWAMessageMedia,
  proto,
  type WAMessage,
  type WASocket,
} from 'baileys'

const FIELD_STICKER = 26          // Message.stickerMessage
const FIELD_STICKER_AUDIO = 26    // StickerMessage.audio (ausente no WAProto)
const FIELD_SOUND_WRAPPER = 134   // Message.soundSticker (FutureProofMessage, ausente no WAProto)
const FIELD_FUTURE_PROOF_MESSAGE = 1
const SIDECAR_CHUNK = 64 * 1024

/**
 * Symbol enumerável para marcar a Message que deve sair no envelope 134.
 * Sobrevive a spreads `{ ...message }` internos do Baileys e é ignorado pelo protobufjs.
 */
export const SOUND_STICKER_BYTES = Symbol.for('whatsapp-sticker-bot.sound-wrapper')
type MarkedMessage = proto.IMessage & { [SOUND_STICKER_BYTES]?: Uint8Array }

/** Propriedade anexada em StickerMessage decodificada de uma figurinha com som recebida. */
export const STICKER_AUDIO_PROP = 'soundStickerAudio'
type StickerWithAudio = proto.Message.IStickerMessage & {
  [STICKER_AUDIO_PROP]?: proto.Message.IAudioMessage
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = []
  let v = value
  do {
    let byte = v % 128
    v = Math.floor(v / 128)
    if (v > 0) byte |= 0x80
    bytes.push(byte)
  } while (v > 0)
  return Buffer.from(bytes)
}

/** Campo protobuf length-delimited (wire type 2). */
function lengthField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(payload.length), payload])
}

/** Monta os bytes do FutureProofMessage que vai no campo 134 de Message. */
export function buildSoundStickerWrapper(
  sticker: proto.Message.IStickerMessage,
  audio: proto.Message.IAudioMessage,
): Buffer {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ])
  const innerMessage = lengthField(FIELD_STICKER, stickerBytes)
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage)
}

let encoderInstalled = false

/**
 * Instala o hook em `proto.Message.encode` para enviar mensagens marcadas no
 * envelope 134. Demais mensagens seguem inalteradas. Também cobre a cópia
 * `deviceSentMessage` enviada aos outros aparelhos do próprio usuário.
 */
export function installSoundStickerEncoder(): void {
  if (encoderInstalled) return
  const original = proto.Message.encode
  const patched = function encode(
    message: MarkedMessage,
    writer?: Parameters<typeof original>[1],
  ) {
    const wrapper = message?.[SOUND_STICKER_BYTES]
    if (!wrapper) return original.call(proto.Message, message, writer)
    // Mantém stickerMessage no objeto até aqui só para o Baileys definir mediatype="sticker".
    const { stickerMessage: _onlyForStanza, ...rest } = message
    const out = original.call(proto.Message, rest, writer)
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper)
    return out
  }
  proto.Message.encode = patched as typeof original
  encoderInstalled = true
}

/** Extrai campos length-delimited (wire type 2) de primeiro nível de um protobuf. */
function readLengthFields(data: Uint8Array): Array<[number, Uint8Array]> {
  const fields: Array<[number, Uint8Array]> = []
  let pos = 0

  const readVarint = (): number => {
    let result = 0
    let shift = 0
    let byte: number
    do {
      if (pos >= data.length) throw new Error('protobuf truncado')
      byte = data[pos++]!
      result += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return result
  }

  while (pos < data.length) {
    const tag = readVarint()
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) {
      readVarint()
    } else if (wire === 1) {
      pos += 8
    } else if (wire === 5) {
      pos += 4
    } else if (wire === 2) {
      const size = readVarint()
      fields.push([field, data.subarray(pos, pos + size)])
      pos += size
    } else {
      throw new Error(`wire type ${wire} não suportado`)
    }
    if (pos > data.length) throw new Error('protobuf truncado')
  }
  return fields
}

function getFieldBytes(data: Uint8Array, field: number): Uint8Array | undefined {
  return readLengthFields(data).find(([n]) => n === field)?.[1]
}

/** Decodifica o envelope 134 → 1 → 26 (sticker) → 26 (áudio). */
export function readSoundSticker(
  messageBytes: Uint8Array,
): { sticker: proto.Message.IStickerMessage; audio?: proto.Message.IAudioMessage } | undefined {
  try {
    const wrapper = getFieldBytes(messageBytes, FIELD_SOUND_WRAPPER)
    const inner = wrapper && getFieldBytes(wrapper, FIELD_FUTURE_PROOF_MESSAGE)
    const stickerBytes = inner && getFieldBytes(inner, FIELD_STICKER)
    if (!stickerBytes) return undefined
    const audioBytes = getFieldBytes(stickerBytes, FIELD_STICKER_AUDIO)
    return {
      sticker: proto.Message.StickerMessage.decode(stickerBytes),
      audio: audioBytes ? proto.Message.AudioMessage.decode(audioBytes) : undefined,
    }
  } catch {
    return undefined
  }
}

/** Tag varint do campo 134, wire type 2 (134 * 8 + 2 = 1074 → 0xb2 0x08). */
const SOUND_TAG = Buffer.from([0xb2, 0x08])
let decoderInstalled = false

/**
 * Instala o hook em `proto.Message.decode` para que figurinhas com som recebidas
 * não cheguem vazias — elas viram `stickerMessage` com o áudio anexado.
 */
export function installSoundStickerDecoder(): void {
  if (decoderInstalled) return
  const original = proto.Message.decode as (...args: unknown[]) => proto.Message
  const patched = function decode(...args: unknown[]): proto.Message {
    const [source, length] = args as [
      Uint8Array | { buf: Uint8Array; pos: number } | undefined,
      number | undefined,
    ]
    let bytes: Uint8Array | undefined
    if (source instanceof Uint8Array) {
      bytes = source
    } else if (source && typeof length === 'number') {
      bytes = source.buf.subarray(source.pos, source.pos + length)
    }

    const message = original.apply(proto.Message, args)
    if (
      bytes &&
      !message.stickerMessage &&
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(SOUND_TAG) >= 0
    ) {
      const sound = readSoundSticker(bytes)
      if (sound) {
        if (sound.audio) {
          (sound.sticker as StickerWithAudio)[STICKER_AUDIO_PROP] = sound.audio
        }
        message.stickerMessage = sound.sticker as proto.Message.StickerMessage
      }
    }
    return message
  }
  proto.Message.decode = patched as unknown as typeof proto.Message.decode
  decoderInstalled = true
}

/** Retorna o AudioMessage anexado a uma figurinha com som recebida, se houver. */
export function getStickerAudio(
  sticker: proto.Message.IStickerMessage | null | undefined,
): proto.Message.IAudioMessage | undefined {
  return (sticker as StickerWithAudio | null | undefined)?.[STICKER_AUDIO_PROP]
}

/**
 * Gera o streamingSidecar (HMAC-SHA256 truncado em 10 bytes por bloco de 64 KiB
 * do áudio cifrado), necessário para reprodução no iOS/Android/Web.
 */
export async function createStreamingSidecar(
  audio: Buffer,
  mediaKey: Uint8Array,
  fileEncSha256: Uint8Array,
): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio')
  if (!iv || !cipherKey || !macKey) {
    throw new Error('Não consegui derivar as chaves de mídia do áudio.')
  }

  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()])
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10)
  const hash = createHash('sha256').update(encrypted).update(mac).digest()

  if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256))) {
    throw new Error('Hash do áudio cifrado não conferiu com o upload.')
  }

  const parts: Buffer[] = []
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start)
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK)
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10))
  }
  return Buffer.concat(parts)
}

export interface SendSoundStickerInput {
  /** WebP 512×512 (estático ou animado). */
  sticker: Buffer
  /** Áudio Ogg/Opus mono 48 kHz. */
  audio: Buffer
  /** Duração do áudio em milissegundos. */
  durationMs: number
  /** true se o WebP for animado. */
  animated: boolean
  /** Mensagem citada (reply), se houver. */
  quoted?: WAMessage
}

/**
 * Faz upload do WebP e do Ogg/Opus em paralelo, monta o envelope 134 e envia a
 * figurinha com áudio.
 */
export async function sendSoundSticker(
  sock: WASocket,
  jid: string,
  input: SendSoundStickerInput,
): Promise<{ id: string; audio: proto.Message.IAudioMessage }> {
  if (!sock.user?.id) throw new Error('Socket ainda não autenticado.')

  const uploadOpts = {
    upload: sock.waUploadToServer,
    mediaUploadTimeoutMs: 60_000,
  }
  const seconds = Math.max(1, Math.ceil(input.durationMs / 1000))

  const [visual, sound] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: input.sticker, isAnimated: input.animated, width: 512, height: 512 },
      uploadOpts,
    ),
    prepareWAMessageMedia(
      { audio: input.audio, mimetype: 'audio/ogg; codecs=opus', seconds },
      uploadOpts,
    ),
  ])

  const stickerMessage = visual.stickerMessage
  const audioMessage = sound.audioMessage
  if (!stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
    throw new Error('Falha ao preparar as mídias da figurinha com áudio.')
  }

  audioMessage.seconds = seconds
  audioMessage.streamingSidecar = await createStreamingSidecar(
    input.audio,
    audioMessage.mediaKey,
    audioMessage.fileEncSha256,
  )

  const waMessage = generateWAMessageFromContent(jid, visual, {
    userJid: sock.user.id,
    quoted: input.quoted,
  })
  const content = waMessage.message as MarkedMessage | null | undefined
  if (!content?.stickerMessage || !waMessage.key.id) {
    throw new Error('Falha ao montar a mensagem da figurinha com áudio.')
  }

  content.stickerMessage.isAnimated = input.animated
  content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage)

  installSoundStickerEncoder()
  await sock.relayMessage(jid, content, { messageId: waMessage.key.id })
  return { id: waMessage.key.id, audio: audioMessage }
}

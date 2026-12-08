import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from 'baileys'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pino from 'pino'
import QRCode from 'qrcode-terminal'
import { fetchMediaFromUrl } from './link.js'
import {
  installSoundStickerDecoder,
  installSoundStickerEncoder,
  sendSoundSticker,
} from './sound-sticker.js'
import {
  convertAudioToOpus,
  convertToSticker,
  type StickerAudio,
  type StickerOptions,
  type StickerOutput,
} from './sticker.js'

const AUTH_DIR = process.env.STICKER_AUTH_DIR ?? 'auth'
const LOCK_FILE = join(AUTH_DIR, 'session.lock')
const DEBUG = process.env.STICKER_DEBUG === '1'
// Em modo normal, silencia os logs JSON do Baileys (ruído tipo "stream errored out").
const logger = pino({ level: process.env.STICKER_LOG_LEVEL ?? (DEBUG ? 'warn' : 'silent') })
/** Se definido (ex.: 5511999999999), conecta via código de pareamento em vez de QR. */
const PAIRING_PHONE = process.env.STICKER_PHONE?.replace(/\D/g, '')
/**
 * self (padrão): bot conectado à própria conta — processa apenas o auto-chat
 * (mensagens que você manda pro chat "Você"). Mensagens de outras pessoas
 * NÃO são tocadas.
 * bot: conta dedicada — qualquer pessoa manda mídia e recebe figurinha.
 */
const MODE = (process.env.STICKER_MODE === 'bot' ? 'bot' : 'self') as 'self' | 'bot'
/** IDs das mensagens enviadas pelo próprio bot (guard anti-loop no auto-chat). */
const sentByBot = new Set<string>()

/** Log de fluxo detalhado (ativo com STICKER_DEBUG=1). */
function dbg(msg: string, data?: unknown): void {
  if (!DEBUG) return
  let suffix = ''
  if (data !== undefined) {
    try {
      suffix = ' ' + JSON.stringify(data)
    } catch {
      suffix = ' [não-serializável]'
    }
  }
  console.log(`[dbg] ${msg}${suffix}`)
}

const HELP_TEXT = [
  '🤖 *Bot de Figurinhas*',
  '',
  'Mande uma *imagem*, *GIF*, *vídeo* — ou um *link* — e eu devolvo a figurinha:',
  '• Imagem → figurinha estática',
  '• GIF/vídeo → figurinha animada (primeiros ~6s, *com som* se o vídeo tiver áudio 🔊)',
  '• Link do YouTube, Tenor, TikTok etc. → figurinha do vídeo (com som quando disponível)',
  '• Responda uma imagem, GIF, vídeo ou figurinha com um *áudio/nota de voz* → figurinha com esse som 🎵',
  '• Em *grupos*: marque *@figurinator* na legenda da mídia/link ou respondendo a mensagem',
  '',
  '*Opções (na legenda, link ou junto do @figurinator):*',
  '• *-s* (ou *sem som* / *mudo*) → gera a figurinha sem áudio',
  '• *pbn* → filtro preto e branco noir com contraste forte, vinheta e grain 🎬',
  '',
  'Depois é só tocar na figurinha e adicionar aos favoritos 😉',
].join('\n')

/** Palavra-chave do filtro preto & branco. */
const PADRAO_PBN = /\b(pbn|bw|preto(\s*e\s*branco)?)\b/i
/** Flag/palavra-chave para silenciar o áudio da figurinha (-s, mudo, sem som). */
const PADRAO_MUDO = /(?:^|\s)-s(?:\s|$)|\b(mudo|mute|sem\s*som|sem\s*[aá]udio)\b/i
/** Gatilho explícito para acionar o bot em grupos (evita disparar em menções comuns). */
const PADRAO_GATILHO_GRUPO = /@figurinator\b/i

function log(msg: string): void {
  console.log(`[${new Date().toLocaleTimeString('pt-BR', { hour12: false })}] ${msg}`)
}

/**
 * Impede duas instâncias com a mesma sessão — o WhatsApp derruba uma quando a
 * outra conecta e, com auto-reconnect, isso vira um loop infinito de conflito.
 */
async function acquireLock(): Promise<void> {
  await mkdir(AUTH_DIR, { recursive: true })
  const existente = await readFile(LOCK_FILE, 'utf8').catch(() => null)
  if (existente) {
    const pid = Number(existente.trim())
    const vivo =
      Number.isInteger(pid) &&
      pid > 0 &&
      ((): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      })()
    if (vivo && pid !== process.pid) {
      log(`⛔ Outra instância do bot já está rodando (pid ${pid}). Encerro para não brigar pela mesma sessão.`)
      process.exit(1)
    }
    if (!vivo) log('lockfile órfão (processo anterior morreu) — assumindo a sessão.')
  }
  await writeFile(LOCK_FILE, String(process.pid))
}

async function releaseLock(): Promise<void> {
  await rm(LOCK_FILE, { force: true }).catch(() => {})
}

interface MediaInfo {
  mime: string
  caption?: string
}

interface QuotedContext {
  quotedMessage?: unknown
  quotedMessageId?: string
  remoteJid?: string
}

interface UnwrappedMessage {
  imageMessage?: { mimetype?: string; caption?: string }
  videoMessage?: { mimetype?: string; caption?: string }
  audioMessage?: { mimetype?: string; contextInfo?: QuotedContext }
  documentMessage?: { mimetype?: string }
  stickerMessage?: { mimetype?: string }
  conversation?: string
  extendedTextMessage?: { text?: string; contextInfo?: QuotedContext }
}

/** Desembrulha camadas de mensagens efêmeras/view-once. */
function unwrapMessage(message: unknown): UnwrappedMessage | undefined {
  let current: any = message
  for (let i = 0; i < 5 && current; i += 1) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message
    } else {
      break
    }
  }
  return current ?? undefined
}

/** Identifica a mídia da mensagem (imagem, GIF, vídeo, sticker ou documento de mídia). */
function extractMedia(message: UnwrappedMessage | undefined, incluirSticker = false): MediaInfo | null {
  if (!message) return null

  if (message.imageMessage) {
    return { mime: message.imageMessage.mimetype || 'image/jpeg', caption: message.imageMessage.caption }
  }

  if (message.videoMessage) {
    return { mime: message.videoMessage.mimetype || 'video/mp4', caption: message.videoMessage.caption }
  }

  if (incluirSticker && message.stickerMessage) {
    return { mime: message.stickerMessage.mimetype || 'image/webp' }
  }

  const docMime = message.documentMessage?.mimetype
  if (docMime && (docMime.startsWith('image/') || docMime.startsWith('video/'))) {
    return { mime: docMime }
  }

  return null
}

async function handleMessage(sock: WASocket, m: WAMessage, opts: StickerOptions = {}): Promise<void> {
  const jid = m.key.remoteJid
  if (!jid || jid === 'status@broadcast') return
  dbg('handleMessage', { jid, fromMe: m.key.fromMe, id: m.key.id, mode: MODE })

  const ownJid = sock.user ? jidNormalizedUser(sock.user.id) : undefined
  const ownLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : undefined
  // O auto-chat pode chegar como JID de número OU como JID @lid (privacidade
  // nova do WhatsApp) — compara com os dois.
  const isSelfChat = Boolean(
    (ownJid && jidNormalizedUser(jid) === ownJid) ||
    (ownLid && jidNormalizedUser(jid) === ownLid),
  )
  const isGroup = jid.endsWith('@g.us')
  dbg('contexto', { ownJid, ownLid, isSelfChat, isGroup })

  if (MODE === 'self') {
    // Processa o auto-chat ("Você") e grupos (nestes, apenas quando marcados com @figurinator).
    if (!isSelfChat && !isGroup) {
      dbg('ignorada: fora do auto-chat/grupo (MODE=self)')
      return
    }
    // Ignora ecos das mensagens enviadas pelo próprio bot (anti-loop).
    if (m.key.fromMe && m.key.id && sentByBot.has(m.key.id)) {
      dbg('ignorada: eco do próprio bot (anti-loop)')
      return
    }
  } else {
    // Conta dedicada: ignora ecos do bot e processa mensagens recebidas.
    if (m.key.fromMe) {
      dbg('ignorada: fromMe (MODE=bot)')
      return
    }
  }

  const unwrapped = unwrapMessage(m.message)

  // Áudio/nota de voz respondendo uma imagem, GIF, vídeo ou figurinha (somente fora de grupo).
  if (!isGroup && unwrapped?.audioMessage?.contextInfo?.quotedMessage) {
    const handled = await handleAudioReply(sock, m, jid, unwrapped.audioMessage, opts)
    if (handled) return
  }

  const media = extractMedia(unwrapped)
  const text = unwrapped?.conversation ?? unwrapped?.extendedTextMessage?.text ?? ''
  const textoComando = media?.caption ?? text
  const gatilhoGrupo = PADRAO_GATILHO_GRUPO.test(textoComando)

  // Em grupos, só aciona quando a mensagem marca explicitamente @figurinator.
  if (isGroup && !gatilhoGrupo) {
    dbg('ignorada: grupo sem @figurinator')
    return
  }

  if (!media) {
    dbg('sem mídia reconhecida', {
      chaves: unwrapped ? Object.keys(unwrapped) : [],
    })

    const pbnPedido = PADRAO_PBN.test(text)
    const mudoPedido = PADRAO_MUDO.test(text)
    const cmdOpts: StickerOptions = {
      ...opts,
      ...(pbnPedido ? { pretoEBranco: true } : {}),
      ...(mudoPedido ? { comAudio: false } : {}),
    }

    // Respondendo uma mídia/figurinha/link com "@figurinator" (grupo) ou "pbn" (auto-chat).
    const ctx = unwrapped?.extendedTextMessage?.contextInfo
    if ((gatilhoGrupo || pbnPedido) && ctx?.quotedMessage) {
      const quotedUnwrapped = unwrapMessage(ctx.quotedMessage)
      const quotedMedia = extractMedia(quotedUnwrapped, true)
      if (quotedMedia) {
        const pseudo = {
          key: {
            remoteJid: ctx.remoteJid ?? jid,
            id: ctx.quotedMessageId ?? `quoted-${m.key.id}`,
            fromMe: false,
          },
          message: ctx.quotedMessage,
        } as unknown as WAMessage
        await processarMedia(sock, pseudo, m, jid, quotedMedia, cmdOpts)
        return
      }
      const quotedText = quotedUnwrapped?.conversation ?? quotedUnwrapped?.extendedTextMessage?.text ?? ''
      const quotedUrl = quotedText.match(/https?:\/\/[^\s<>"']+/i)?.[0]
      if (quotedUrl) {
        await processLink(sock, m, jid, quotedUrl, cmdOpts)
        return
      }
    }

    // Texto com link? → baixa a mídia e transforma em figurinha.
    const url = text.match(/https?:\/\/[^\s<>"']+/i)?.[0]
    if (url) {
      await processLink(sock, m, jid, url, cmdOpts)
      return
    }

    // Em conversa privada, responde textos com as instruções (em grupo, ignora).
    const isText = Boolean(unwrapped?.conversation || unwrapped?.extendedTextMessage?.text)
    if (MODE === 'bot' && !m.key.fromMe && !isGroup && isText) {
      await sock.sendMessage(jid, { text: HELP_TEXT })
    }
    return
  }

  // Opções na legenda da mídia ("pbn" → noir; "-s"/"sem som"/"mudo" → sem áudio).
  const optsFinais: StickerOptions = {
    ...opts,
    ...(media.caption && PADRAO_PBN.test(media.caption) ? { pretoEBranco: true } : {}),
    ...(media.caption && PADRAO_MUDO.test(media.caption) ? { comAudio: false } : {}),
  }

  await processarMedia(sock, m, m, jid, media, optsFinais)
}

/** Baixa a mídia de `mediaMsg`, converte em figurinha e responde em `replyMsg`. */
async function processarMedia(
  sock: WASocket,
  mediaMsg: WAMessage,
  replyMsg: WAMessage,
  jid: string,
  media: MediaInfo,
  opts: StickerOptions,
): Promise<void> {
  dbg('mídia detectada', media)
  await sock.sendMessage(jid, { react: { text: '⏳', key: replyMsg.key } })

  try {
    const raw = await downloadMediaMessage(mediaMsg, 'buffer', {}, {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    })
    const buffer = Buffer.from(raw as Uint8Array)
    if (buffer.length === 0) throw new Error('mídia vazia')
    dbg(`download ok: ${buffer.length} bytes`)

    const sticker = await converterEEnviar(sock, jid, replyMsg, { buffer, mime: media.mime }, opts)
    await sock.sendMessage(jid, { react: { text: '✅', key: replyMsg.key } })

    if (sticker.oversized) {
      await sock.sendMessage(jid, {
        text: '⚠️ A figurinha ficou grande demais mesmo comprimindo. Tente um trecho mais curto.',
      })
    }
    log(`figurinha enviada para ${jid} (${descreverSticker(sticker)})`)
  } catch (err) {
    log(`erro ao processar mídia: ${err instanceof Error ? err.message : String(err)}`)
    await sock.sendMessage(jid, { react: { text: '❌', key: replyMsg.key } }).catch(() => {})
    await sock.sendMessage(jid, {
      text: '❌ Não consegui converter essa mídia em figurinha. Tente outra imagem, GIF ou vídeo.',
    }).catch(() => {})
  }
}

/** Formata tipo e tamanho da figurinha para logs. */
function descreverSticker(sticker: StickerOutput): string {
  const tipo = sticker.animated ? 'animada' : 'estática'
  const kb = (sticker.buffer.length / 1024).toFixed(0)
  if (sticker.audio) {
    const audioKb = (sticker.audio.buffer.length / 1024).toFixed(0)
    const seg = (sticker.audio.durationMs / 1000).toFixed(1)
    return `${tipo} c/ som, ${kb} KB + áudio ${audioKb} KB/${seg}s`
  }
  return `${tipo}, ${kb} KB`
}

/**
 * Combina um áudio/nota de voz enviado em resposta a uma imagem, GIF, vídeo ou
 * figurinha em uma figurinha com som. Retorna false se o citado não for mídia.
 */
async function handleAudioReply(
  sock: WASocket,
  m: WAMessage,
  jid: string,
  audioMsg: { mimetype?: string; contextInfo?: QuotedContext },
  opts: StickerOptions = {},
): Promise<boolean> {
  const ctx = audioMsg.contextInfo
  if (!ctx?.quotedMessage) return false

  const quotedUnwrapped = unwrapMessage(ctx.quotedMessage)
  const quotedMedia = extractMedia(quotedUnwrapped, true)
  if (!quotedMedia) return false

  dbg('áudio respondendo mídia detectado', { audioMime: audioMsg.mimetype, quotedMime: quotedMedia.mime })
  await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } })

  try {
    const pseudo = {
      key: {
        remoteJid: ctx.remoteJid ?? jid,
        id: ctx.quotedMessageId ?? `quoted-${m.key.id}`,
        fromMe: false,
      },
      message: ctx.quotedMessage,
    } as unknown as WAMessage

    const [rawAudio, rawVisual] = await Promise.all([
      downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }),
      downloadMediaMessage(pseudo, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }),
    ])
    const audioBuf = Buffer.from(rawAudio as Uint8Array)
    const visualBuf = Buffer.from(rawVisual as Uint8Array)
    if (audioBuf.length === 0 || visualBuf.length === 0) {
      throw new Error('áudio ou mídia citada vazios')
    }

    const audioOpus = await convertAudioToOpus(audioBuf, audioMsg.mimetype || 'audio/ogg')
    const sticker = await converterEEnviar(
      sock,
      jid,
      m,
      { buffer: visualBuf, mime: quotedMedia.mime },
      { ...opts, comAudio: false },
      audioOpus,
    )
    await sock.sendMessage(jid, { react: { text: '✅', key: m.key } })
    log(`figurinha (áudio + mídia citada) enviada para ${jid} (${descreverSticker(sticker)})`)
  } catch (err) {
    log(`erro ao combinar áudio com mídia: ${err instanceof Error ? err.message : String(err)}`)
    await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {})
    await sock.sendMessage(jid, {
      text: '❌ Não consegui juntar esse áudio com a mídia citada em uma figurinha com som.',
    }).catch(() => {})
  }
  return true
}

/** Converte a mídia em figurinha e envia no chat (usado por mídia direta, link e áudio+mídia). */
async function converterEEnviar(
  sock: WASocket,
  jid: string,
  m: WAMessage,
  input: { buffer: Buffer; mime: string },
  opts: StickerOptions = {},
  audioOverride?: StickerAudio,
): Promise<StickerOutput> {
  const sticker = await convertToSticker(input, opts)
  const audio = audioOverride ?? sticker.audio
  const resultado: StickerOutput = audio ? { ...sticker, audio } : sticker

  dbg('conversão ok', {
    animada: resultado.animated,
    bytes: resultado.buffer.length,
    audioBytes: resultado.audio?.buffer.length ?? 0,
    audioMs: resultado.audio?.durationMs ?? 0,
    oversized: resultado.oversized ?? false,
    fundoRemovido: resultado.fundoRemovido ?? false,
  })

  let sentId: string | undefined
  if (resultado.audio) {
    const sent = await sendSoundSticker(sock, jid, {
      sticker: resultado.buffer,
      audio: resultado.audio.buffer,
      durationMs: resultado.audio.durationMs,
      animated: resultado.animated,
      quoted: m,
    })
    sentId = sent.id
  } else {
    const sent = await sock.sendMessage(jid, {
      sticker: resultado.buffer,
      isAnimated: resultado.animated,
    }, { quoted: m })
    sentId = sent?.key?.id ?? undefined
  }

  dbg(`figurinha enviada, id=${sentId ?? '?'}`)
  if (sentId) {
    sentByBot.add(sentId)
    if (sentByBot.size > 1000) sentByBot.clear()
  }
  return resultado
}

/** Baixa a mídia de um link (Tenor, YouTube, TikTok...), converte e responde. */
async function processLink(
  sock: WASocket,
  m: WAMessage,
  jid: string,
  rawUrl: string,
  opts: StickerOptions = {},
): Promise<void> {
  dbg('link detectado', { url: rawUrl, pbn: Boolean(opts.pretoEBranco), comAudio: opts.comAudio !== false })
  await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } })

  try {
    const midia = await fetchMediaFromUrl(rawUrl, { comAudio: opts.comAudio })
    dbg('download do link ok', { origem: midia.origem, mime: midia.mime, bytes: midia.buffer.length })

    const sticker = await converterEEnviar(sock, jid, m, { buffer: midia.buffer, mime: midia.mime }, opts)
    await sock.sendMessage(jid, { react: { text: '✅', key: m.key } })
    log(`figurinha de link (${midia.origem}) enviada para ${jid} (${descreverSticker(sticker)})`)

    if (sticker.oversized) {
      await sock.sendMessage(jid, {
        text: '⚠️ A figurinha ficou grande demais mesmo comprimindo. Tente um trecho mais curto.',
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log(`erro ao processar link: ${msg}`)
    await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {})
    await sock.sendMessage(jid, {
      text: `❌ Não consegui transformar esse link em figurinha.\n_${msg.slice(0, 300)}_`,
    }).catch(() => {})
  }
}

async function startBot(): Promise<void> {
  installSoundStickerEncoder()
  installSoundStickerDecoder()
  await acquireLock()
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()
  dbg('startBot', {
    mode: MODE,
    phone: PAIRING_PHONE ?? null,
    registered: state.creds.registered,
    versaoWA: version.join('.'),
  })

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) =>
      jid === 'status@broadcast' ||
      jid.endsWith('@newsletter') ||
      jid.endsWith('@broadcast'),
    getMessage: async () => undefined,
  })

  sock.ev.on('creds.update', saveCreds)

  let pairingRequested = false

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update
    dbg('connection.update', { connection, qr: qr ? 'sim' : undefined })

    // Pareamento por código de telefone: pede o código quando o primeiro QR
    // é emitido (socket pronto). Pedir antes disso derruba a conexão com 401.
    if (qr && PAIRING_PHONE && !state.creds.registered && !pairingRequested) {
      pairingRequested = true
      sock.requestPairingCode(PAIRING_PHONE)
        .then((code) => {
          const pretty = code.match(/.{1,4}/g)?.join('-') ?? code
          console.log(`\n🔑 Código de pareamento: ${pretty}\n`)
          console.log('No WhatsApp do celular:')
          console.log('  Aparelhos conectados → Conectar um aparelho → Conectar com o número de telefone')
          console.log(`  e digite o código acima em até ~2 minutos.\n`)
        })
        .catch((err) => {
          log(`falha ao pedir código de pareamento: ${err instanceof Error ? err.message : String(err)}`)
        })
    }

    if (qr && !PAIRING_PHONE) {
      console.log('\n📱 Escaneie o QR code abaixo com o scanner DENTRO do WhatsApp (não use a câmera do celular):\n')
      QRCode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      log('✅ Conectado! Mande imagem, GIF ou vídeo para este número e receba a figurinha.')
    }

    if (connection === 'close') {
      const statusCode = (
        lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      )?.output?.statusCode

      if (statusCode === DisconnectReason.loggedOut) {
        if (PAIRING_PHONE) {
          // Recuperação automática: limpa credenciais inválidas e re-pareia.
          log('❌ Sessão inválida/deslogada. Limpando auth/ e gerando novo código em 3s...')
          await rm(AUTH_DIR, { recursive: true, force: true })
        } else {
          log('❌ Sessão deslogada. Apague a pasta auth/ e rode novamente para escanear um novo QR.')
          await releaseLock()
          process.exit(2)
        }
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        // Outra instância assumiu a sessão — reconectar só alimentaria o loop.
        log('⛔ Esta sessão foi assumida por outra instância (mesma pasta auth/ em uso). Encerro aqui.')
        process.exit(1)
      }

      log(`🔌 Conexão caiu (código ${statusCode}). Reiniciando em 3s...`)
      setTimeout(() => {
        startBot().catch((err) => {
          log(`falha ao reconectar: ${err instanceof Error ? err.message : String(err)}`)
          process.exit(1)
        })
      }, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    dbg(`messages.upsert type=${type}, ${messages.length} mensagem(ns)`)
    if (type !== 'notify') return
    for (const m of messages) {
      dbg('mensagem recebida', {
        jid: m.key.remoteJid,
        fromMe: m.key.fromMe,
        id: m.key.id,
        ts: String(m.messageTimestamp),
        tipos: m.message
          ? Object.keys(m.message).filter((k) => k !== 'messageContextInfo')
          : [],
      })
      await handleMessage(sock, m).catch((err) => {
        log(`erro ao processar mensagem: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  })
}

async function shutdown(signal: string): Promise<void> {
  log(`encerrando (${signal})...`)
  await releaseLock()
  process.exit(0)
}

process.on('SIGINT', () => { void shutdown('SIGINT') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })

log('🚀 Iniciando bot de figurinhas...')
startBot().catch((err) => {
  log(`falha ao iniciar: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})

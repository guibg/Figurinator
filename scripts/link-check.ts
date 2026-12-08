/**
 * Teste do pipeline de links (sem WhatsApp):
 * Tenor (descobrindo um GIF ao vivo na home) + YouTube (via yt-dlp).
 *
 * Uso: npm run check:links
 *      (ou passe URLs: npx tsx scripts/link-check.ts <url1> <url2> ...)
 */
import { fetchMediaFromUrl } from '../src/link.js'
import { convertToSticker } from '../src/sticker.js'

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const YOUTUBE_TESTE = 'https://www.youtube.com/watch?v=jNQXAC9IVRw' // "Me at the zoo" (primeiro vídeo do YouTube)

let falhas = 0

function reportar(nome: string, resultado: Promise<unknown>): Promise<void> {
  return resultado
    .then(async (midia: any) => {
      const sticker = await convertToSticker({ buffer: midia.buffer, mime: midia.mime })
      console.log(
        `✓ ${nome}: origem=${midia.origem}, mime=${midia.mime}, ` +
        `mídia ${(midia.buffer.length / 1024).toFixed(0)} KB → ` +
        `figurinha ${sticker.animated ? 'animada' : 'estática'} de ${(sticker.buffer.length / 1024).toFixed(0)} KB` +
        `${sticker.oversized ? ' (OVERSIZED!)' : ''}`,
      )
      if (sticker.oversized) falhas += 1
    })
    .catch((err) => {
      falhas += 1
      console.error(`✗ ${nome}: ${err instanceof Error ? err.message : String(err)}`)
    })
}

async function acharGifNaHomeDoTenor(): Promise<string> {
  const res = await fetch('https://tenor.com', {
    headers: { 'user-agent': UA },
    signal: AbortSignal.timeout(20_000),
  })
  const html = await res.text()
  const caminho = html.match(/href="(\/view\/[^"]+)"/i)?.[1]
  if (!caminho) throw new Error('nenhum link /view/ na home do Tenor')
  return `https://tenor.com${caminho}`
}

async function main(): Promise<void> {
  const alvos = process.argv.slice(2)

  if (alvos.length > 0) {
    for (const url of alvos) {
      await reportar(url, fetchMediaFromUrl(url))
    }
  } else {
    console.log('— Tenor —')
    try {
      const gifUrl = await acharGifNaHomeDoTenor()
      console.log(`  gif escolhido: ${gifUrl}`)
      await reportar('Tenor (página view)', fetchMediaFromUrl(gifUrl))
    } catch (err) {
      falhas += 1
      console.error(`✗ Tenor (descoberta): ${err instanceof Error ? err.message : String(err)}`)
    }

    console.log('— YouTube (yt-dlp) —')
    await reportar(YOUTUBE_TESTE, fetchMediaFromUrl(YOUTUBE_TESTE))
  }

  if (falhas > 0) {
    console.error(`\n${falhas} teste(s) falharam`)
    process.exit(1)
  }
  console.log('\n✅ Links OK')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})

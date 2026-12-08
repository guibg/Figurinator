declare module 'qrcode-terminal' {
  interface GenerateOptions {
    small?: boolean
  }
  export function generate(text: string, options?: GenerateOptions): void
  export function setErrorLevel(level: string): void
}

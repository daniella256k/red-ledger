/// <reference path="../node_modules/vite/client.d.ts" />
declare module '*.css'
declare module '*?raw' {
  const text: string
  export default text
}
declare module 'xlsx/dist/cpexcel.full.mjs'

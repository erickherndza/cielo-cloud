// Los `overrides` de package.json suben `glob` y `rimraf` una versión mayor por encima de lo que
// piden sus dependientes. Esto comprueba que las partes que esos dependientes usan siguen funcionando.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const desde = (paquete, dep) => createRequire(require.resolve(paquete))(dep)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overrides-'))
try {
  // archiver-utils → glob.sync
  const utils = createRequire(require.resolve('archiver')).resolve('archiver-utils')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x')
  assert.deepEqual(require(path.join(path.dirname(utils), 'file.js')).expand({ cwd: dir }, '*.txt'), ['a.txt'])

  // flat-cache → rimraf.sync (caché de eslint)
  const deEslint = createRequire(require.resolve('eslint/package.json'))
  const flat = createRequire(deEslint.resolve('file-entry-cache'))('flat-cache')
  const cache = flat.load('prueba', dir)
  cache.setKey('k', 1)
  cache.save(true)
  assert.ok(fs.existsSync(path.join(dir, 'prueba')), 'flat-cache no guardó la caché')
  assert.ok(cache.removeCacheFile())
  assert.ok(!fs.existsSync(path.join(dir, 'prueba')), 'rimraf.sync no borró la caché')

  // exceljs en Node: escritura en flujo (usa archiver) y lectura de vuelta
  const ExcelJS = require('exceljs')
  const archivo = path.join(dir, 'libro.xlsx')
  const w = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: archivo })
  const hoja = w.addWorksheet('H')
  hoja.addRow(['cédula', 12.5]).commit()
  await w.commit()
  const r = new ExcelJS.Workbook()
  await r.xlsx.readFile(archivo)
  assert.deepEqual(r.getWorksheet('H').getRow(1).values.slice(1), ['cédula', 12.5])
  console.log('OK: glob y rimraf sustituidos funcionan con sus dependientes')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

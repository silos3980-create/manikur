import { mkdir, copyFile, rm } from 'node:fs/promises';
// Публикуется только этот список. SQL, тесты, логи и секреты не попадают на сайт.
await rm(new URL('./public/', import.meta.url), { recursive: true, force: true });
await mkdir(new URL('./public/', import.meta.url), { recursive: true });
for (const file of ['index.html', 'config.js', 'cloud.js']) {
  await copyFile(new URL(file, import.meta.url), new URL(`public/${file}`, import.meta.url));
}
console.log('Static site prepared in public/');

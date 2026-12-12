// Testhjælper: én "AI-app" der skriver minder og synkroniserer, mens andre gør det samme mod samme datamappe.
import { MemoryStore } from '../../src/store.js';
import { Sync } from '../../src/sync.js';

const [dir, folder, name, n] = process.argv.slice(2);
const store = new MemoryStore({ dataDir: dir });
for (let i = 0; i < Number(n); i++) {
  store.remember({ content: `${name} husker punkt ${i}`, kind: 'event' });
  if (i % 3 === 0) new Sync(store, folder).run();
}
new Sync(store, folder).run();
store.close();

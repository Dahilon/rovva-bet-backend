import { createRovvaServer } from './index.js';
import { createHistoricalReplay } from './historicalReplay.js';

const port = Number(process.env.ROVVA_SERVER_PORT || 8787);
const replay = createHistoricalReplay();
const server = createRovvaServer({ replay });
server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Stop the previous Rovva backend or set ROVVA_SERVER_PORT.` : error.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log(`Rovva historical replay: http://127.0.0.1:${port} · ${replay.info().fixtures.length} fixtures · isolated fake-money wallets`));

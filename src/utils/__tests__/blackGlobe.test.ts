import fs from 'fs';
import path from 'path';

// 1.4.1: the black globe after the background. Checked on the sources, like the
// other wiring tests: the WebView itself cannot run under jest.
const read = (rel: string) => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf8');
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
const globe = code(read('src/components/EarthGlobe.tsx'));
const page = read('assets/globe.html');

describe('black globe (1.4.1)', () => {
    it('the page reports lost graphics and answers the check from a drawing frame', () => {
        expect(page).toMatch(/addEventListener\('webglcontextlost'[^]*?type:'contextLost'/);
        expect(page).toMatch(/d\.type==='ping'\)\{requestAnimationFrame\(/);
        expect(page).toMatch(/isContextLost\(\)/);
        expect(page).toMatch(/type:'pong',id:d\.id,lost:lost/);
    });

    it('the app mounts a new WebView when the graphics or the page process are lost', () => {
        expect(globe).toMatch(/key=\{webViewKey\}/);
        expect(globe).toMatch(/onRenderProcessGone=\{\(\) => reloadSoon\(/);
        expect(globe).toMatch(/onContentProcessDidTerminate=\{\(\) => reloadSoon\(/);
        expect(globe).toMatch(/data\.type === 'contextLost'\) \{\s*reloadSoon\(/);
        expect(globe).toMatch(/if \(data\.lost\) remountGlobe\(/);
    });

    it('checks the page when the app comes back from the background', () => {
        expect(globe).toMatch(/AppState\.addEventListener\('change'/);
        expect(globe).toMatch(/sendToWebView\(\{ type: 'ping', id \}\)/);
        expect(globe).toMatch(/setTimeout\(\(\) => remountGlobe\('no answer after the background'\), PONG_TIMEOUT_MS\)/);
        // still starting: no check, the 15 s start timeout is in charge
        expect(globe).toMatch(/if \(!isReady\.current\) return;\s*refit\(\);/);
    });

    it('can never reload forever: after 3 in a minute it asks the user', () => {
        expect(globe).toMatch(/const MAX_RELOADS = 3;/);
        expect(globe).toMatch(/const RELOAD_WINDOW_MS = 60000;/);
        expect(globe).toMatch(/reloadTimes\.current\.length >= MAX_RELOADS\)[^]*?setLoadError\(true\)/);
    });

    it('sends the trips again to the new page', () => {
        expect(globe).toMatch(/pendingPins\.current = clusteredPinsRef\.current;\s*setWebViewKey\(/);
    });

    it('adds no network address and no new permission', () => {
        const urls = (src: string) => (src.match(/https?:\/\/[^\s'"`)]+/g) || []).sort();
        expect(urls(globe)).toEqual(['https://cdn.jsdelivr.net', 'https://unpkg.com', 'https://unpkg.com']);
    });
});

const express = require('express');
const app = express();
const fs = require('fs');
const cors = require('cors');
const bodyParser = require('body-parser');

const PORT = 3000;
const DB_FILE = 'sentinel_db.json';

app.use(cors());
app.use(bodyParser.json());

// Simple File Database Helper
function getDb() {
    if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify({}));
    return JSON.parse(fs.readFileSync(DB_FILE));
}
function saveDb(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// 1. REGISTER: Create the email record
app.post('/register', (req, res) => {
    const db = getDb();
    const { id, recipient, timestamp } = req.body;
    
    db[id] = {
        recipient: recipient,
        created_at: timestamp,
        opens: 0,
        open_history: [],
        clicks: [],
        known_devices: [] // Track unique devices/IPs
    };
    
    saveDb(db);
    console.log(`[NEW EMAIL] Successfully registered ID for: ${recipient}`);
    res.sendStatus(200);
});

// 2. TRACK: The Pixel Endpoint
app.get('/track/:id', (req, res) => {
    const id = req.params.id;
    const db = getDb();

    if (!db[id]) {
        console.log(`[WARNING] Pixel loaded for UNKNOWN ID: ${id}. The /register step was likely blocked by Chrome.`);
    } else {
        const now = new Date();
        const createdAt = new Date(db[id].created_at);
        const secondsSinceCreation = (now - createdAt) / 1000;
        
        // Capture IP and Device Info
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'Unknown IP';
        const rawUa = req.headers['user-agent'] || 'Unknown Device';
        const uaLower = rawUa.toLowerCase();
        
        // Detect if the request is coming from a known Mail Privacy Proxy
        const isProxy = uaLower.includes('googleimageproxy') || uaLower.includes('applebot') || uaLower.includes('yahoo');
        
        // Create a unique signature for this person's device/network
        const deviceSignature = `${ip} - ${rawUa.substring(0, 40)}...`;

        // Check if this is a brand new device opening the email
        let isNewDevice = false;
        if (!db[id].known_devices) db[id].known_devices = []; 
        if (!db[id].known_devices.includes(deviceSignature)) {
            db[id].known_devices.push(deviceSignature);
            isNewDevice = true;
        }

        // Calculate time since the LAST open (to suppress rapid bursts)
        let secondsSinceLastOpen = Infinity;
        if (db[id].open_history.length > 0) {
            const lastOpenTime = new Date(db[id].open_history[db[id].open_history.length - 1].timestamp);
            secondsSinceLastOpen = (now - lastOpenTime) / 1000;
        }

        // THE ULTIMATE FILTERING LOGIC
        // 1. Compose Shield: Only ignore the first 3 seconds (Sender's compose box rendering the pixel)
        if (secondsSinceCreation < 3) {
            console.log(`[FILTERED - EARLY] Ignored load (${Math.round(secondsSinceCreation)}s). Sender compose box.`);
        } 
        // 2. Burst Limiter: Absorbs rapid-fire duplicate requests from proxy caching
        else if (secondsSinceLastOpen < 60) {
            console.log(`[FILTERED - BURST] Ignored duplicate hit (${Math.round(secondsSinceLastOpen)}s since last open).`);
        } 
        // 3. Genuine Open Logged (Allows the very first proxy hit, or direct user hit)
        else {
            db[id].opens += 1;
            db[id].open_history.push({
                timestamp: now.toISOString(),
                device: deviceSignature,
                is_new_device: isNewDevice,
                is_proxy: isProxy
            });
            saveDb(db);

            const proxyTag = isProxy ? '[Via Mail Proxy]' : '[Direct]';

            if (isNewDevice && db[id].opens > 1) {
                console.log(`\n[FORWARD ALERT?] ${db[id].recipient}'s email opened on a NEW device ${proxyTag}`);
            } else {
                console.log(`\n[OPEN] ${db[id].recipient} opened the email ${proxyTag}`);
            }
        }
    }

    // Return 1x1 Pixel with maximum cache-busting headers
    const transparentGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    res.writeHead(200, {
        'Content-Type': 'image/gif',
        'Content-Length': transparentGif.length,
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        'Pragma': 'no-cache',
        'Expires': '0'
    });
    res.end(transparentGif);
});

// 3. CLICK: Handle Link/Attachment Clicks
app.get('/click', (req, res) => {
    const { dest, id, type } = req.query;
    const db = getDb();

    if (db[id]) {
        db[id].clicks.push({
            url: dest,
            type: type, // 'link' or 'attachment'
            timestamp: new Date().toISOString()
        });
        saveDb(db);
        console.log(`\n[CLICK] ${type.toUpperCase()} clicked: ${dest}`);
    }

    // Redirect user to actual destination
    res.redirect(dest);
});

// 4. STATS DASHBOARD: Beautiful Tailwind UI
app.get('/stats/:id', (req, res) => {
    const id = req.params.id;
    const db = getDb();
    const data = db[id];

    if (!data) {
        return res.status(404).send(`
            <div style="font-family: sans-serif; text-align: center; padding: 50px;">
                <h2>Tracking ID Not Found</h2>
                <p>This email ID does not exist in the database.</p>
            </div>
        `);
    }

    // Process data for the UI
    const totalClicks = data.clicks.filter(c => c.type === 'link').length;
    const totalAttachments = data.clicks.filter(c => c.type === 'attachment').length;
    const sentDate = new Date(data.created_at).toLocaleString();

    // Merge opens and clicks into a single chronological timeline
    let timeline = [];
    data.open_history.forEach((record, index) => {
        const isLikelyForward = record.is_new_device && index > 0;
        
        // Add a visual badge if the open was routed through Google/Apple privacy proxies
        const proxyBadge = record.is_proxy 
            ? `<span class="ml-2 inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-500 border border-slate-200">Mail Proxy</span>` 
            : '';
            
        const actionText = (isLikelyForward ? 'Opened on New Device (Forward?)' : 'Opened Email') + proxyBadge;
        
        timeline.push({ 
            action: actionText, 
            details: `Device/IP: ${record.device}`, 
            time: new Date(record.timestamp), 
            type: isLikelyForward ? 'forward' : 'open' 
        });
    });
    data.clicks.forEach(c => {
        timeline.push({ action: c.type === 'attachment' ? 'Viewed File' : 'Clicked Link', details: c.url, time: new Date(c.timestamp), type: c.type });
    });
    
    // Sort newest first
    timeline.sort((a, b) => b.time - a.time);

    // Generate Timeline HTML
    let timelineHtml = timeline.length === 0 
        ? `<p class="text-slate-500 italic py-4">No activity recorded yet. Waiting for recipient...</p>` 
        : timeline.map(event => {
            const timeFormatted = event.time.toLocaleString();
            let icon, colorClass, bgClass;
            
            if (event.type === 'open') {
                icon = `<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 19v-8.93a2 2 0 01.89-1.664l7-4.666a2 2 0 012.22 0l7 4.666A2 2 0 0121 10.07V19M3 19a2 2 0 002 2h14a2 2 0 002-2M3 19l6.75-4.5M21 19l-6.75-4.5M3 10l6.75 4.5M21 10l-6.75 4.5m0 0l-1.14.76a2 2 0 01-2.22 0l-1.14-.76"></path></svg>`;
                colorClass = 'text-blue-600';
                bgClass = 'bg-blue-100';
            } else if (event.type === 'forward') {
                icon = `<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"></path></svg>`;
                colorClass = 'text-amber-600';
                bgClass = 'bg-amber-100';
            } else if (event.type === 'attachment') {
                icon = `<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"></path></svg>`;
                colorClass = 'text-purple-600';
                bgClass = 'bg-purple-100';
            } else {
                icon = `<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"></path></svg>`;
                colorClass = 'text-emerald-600';
                bgClass = 'bg-emerald-100';
            }

            return `
            <div class="relative flex items-start space-x-4 mb-6">
                <div class="absolute top-8 left-4 -ml-px h-full w-0.5 bg-slate-200" aria-hidden="true"></div>
                <div class="relative flex items-center justify-center w-8 h-8 rounded-full ${bgClass} ${colorClass} ring-8 ring-white">
                    ${icon}
                </div>
                <div class="min-w-0 flex-1 pt-1.5 flex justify-between space-x-4">
                    <div>
                        <p class="text-sm text-slate-900 font-medium">${event.action}</p>
                        ${event.details ? `<p class="text-sm text-slate-500 mt-1 break-all"><a href="${event.details}" target="_blank" class="text-blue-500 hover:underline">${event.details}</a></p>` : ''}
                    </div>
                    <div class="text-right text-sm whitespace-nowrap text-slate-500">
                        <time>${timeFormatted}</time>
                    </div>
                </div>
            </div>`;
        }).join('');

    // The Dashboard UI String
    const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Sentinel | Report</title>
        <script src="https://cdn.tailwindcss.com"></script>
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
        <style>
            body { font-family: 'Inter', sans-serif; }
            .hide-scroll::-webkit-scrollbar { display: none; }
        </style>
    </head>
    <body class="bg-slate-50 min-h-screen">
        
        <!-- Top Nav -->
        <nav class="bg-slate-900 text-white shadow-md">
            <div class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8">
                <div class="flex items-center justify-between h-16">
                    <div class="flex items-center space-x-3">
                        <svg class="w-8 h-8 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
                        <span class="font-bold text-xl tracking-tight">Sentinel</span>
                    </div>
                    <div class="text-sm text-slate-400">ID: ${id.substring(0,8)}...</div>
                </div>
            </div>
        </nav>

        <main class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
            
            <!-- Header Info -->
            <div class="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-8">
                <h1 class="text-2xl font-bold text-slate-900 mb-2">Outreach Report</h1>
                <div class="flex flex-col sm:flex-row sm:items-center text-sm text-slate-500 space-y-2 sm:space-y-0 sm:space-x-6">
                    <div class="flex items-center"><span class="font-semibold text-slate-700 mr-2">To:</span> ${data.recipient}</div>
                    <div class="flex items-center"><span class="font-semibold text-slate-700 mr-2">Sent:</span> ${sentDate}</div>
                    <div class="flex items-center">
                        <span class="relative flex h-3 w-3 mr-2">
                          ${data.opens > 0 ? `<span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span><span class="relative inline-flex rounded-full h-3 w-3 bg-emerald-500"></span>` : `<span class="relative inline-flex rounded-full h-3 w-3 bg-slate-300"></span>`}
                        </span>
                        ${data.opens > 0 ? 'Active' : 'Unopened'}
                    </div>
                </div>
            </div>

            <!-- Stats Grid -->
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-6 mb-8">
                <div class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
                    <div class="text-sm font-medium text-slate-500 mb-1">Total Opens</div>
                    <div class="text-4xl font-bold text-slate-900">${data.opens}</div>
                </div>
                <div class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
                    <div class="text-sm font-medium text-slate-500 mb-1">Links Clicked</div>
                    <div class="text-4xl font-bold text-slate-900">${totalClicks}</div>
                </div>
                <div class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
                    <div class="text-sm font-medium text-slate-500 mb-1">Files Viewed</div>
                    <div class="text-4xl font-bold text-slate-900">${totalAttachments}</div>
                </div>
            </div>

            <!-- Activity Feed -->
            <div class="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
                <h2 class="text-lg font-bold text-slate-900 mb-6 border-b border-slate-100 pb-4">Activity Timeline</h2>
                <div class="flow-root">
                    <ul role="list" class="-mb-8">
                        ${timelineHtml}
                    </ul>
                </div>
            </div>
            
        </main>
    </body>
    </html>
    `;

    res.send(html);
});

app.listen(PORT, () => {
    console.log(`Sentinel Server running on port ${PORT}`);
});
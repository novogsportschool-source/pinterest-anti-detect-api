const express = require('express');
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.text({ limit: '50mb', type: '*/*' }));

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// 1. Умный парсер кук
function formatCookies(sessionData) {
    let sessionObj = sessionData;
    if (typeof sessionData === 'string') {
        try { sessionObj = JSON.parse(sessionData); } catch (e) { return { cookieString: sessionData, csrfToken: '' }; }
    }
    if (sessionObj && sessionObj.session) sessionObj = sessionObj.session;
    let cookieString = '';
    let csrfToken = '';
    if (Array.isArray(sessionObj)) {
        sessionObj.forEach(c => {
            cookieString += `${c.name}=${c.value}; `;
            if (c.name === 'csrftoken') csrfToken = c.value;
        });
    } else if (typeof sessionObj === 'string') {
        cookieString = sessionObj;
        const match = cookieString.match(/csrftoken=([^;]+)/);
        if (match) csrfToken = match[1];
    }
    return { cookieString, csrfToken };
}

// 2. Генератор антидетект-заголовков (защита от бана)
function buildHeaders(cookieString, csrfToken, userAgent, referer) {
    const ua = userAgent || DEFAULT_UA;
    const chromeMatch = ua.match(/Chrome\/(\d+)/);
    const chromeVersion = chromeMatch ? chromeMatch[1] : "122";
    
    let platform = '"Windows"';
    if (ua.includes('Mac OS')) platform = '"macOS"';
    if (ua.includes('Linux')) platform = '"Linux"';
    if (ua.includes('Android')) platform = '"Android"';

    return {
        'Cookie': cookieString,
        'X-CSRFToken': csrfToken,
        'User-Agent': ua,
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'Accept-Language': 'en-US,en;q=0.9,ru;q=0.8',
        'Sec-Ch-Ua': `"Chromium";v="${chromeVersion}", "Not(A:Brand";v="24", "Google Chrome";v="${chromeVersion}"`,
        'Sec-Ch-Ua-Mobile': ua.includes('Mobile') ? '?1' : '?0',
        'Sec-Ch-Ua-Platform': platform,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': referer,
        'X-Requested-With': 'XMLHttpRequest'
    };
}

// 3. Валидация аккаунта в Пинтересте
async function getPinterestUsername(cookieString, csrfToken, proxyAgent, userAgent) {
    try {
        const params = new URLSearchParams({ source_url: '/', data: JSON.stringify({ options: {}, context: {} }) });
        const headers = buildHeaders(cookieString, csrfToken, userAgent, 'https://www.pinterest.com/');
        
        const response = await axios.get(`https://www.pinterest.com/resource/UserSettingsResource/get/?${params.toString()}`, {
            httpsAgent: proxyAgent, timeout: 15000, headers: headers
        });
        return response.data.resource_response.data.username;
    } catch (e) {
        console.error("❌ Pinterest API Error:", e.response?.status || e.message);
        return null;
    }
}

// ================= ЭНДПОИНТЫ =================
app.post('/account/add', async (req, res) => {
    try {
        const proxy = req.headers['x-proxy'] || null;
        const session = req.body.session || req.body; 
        const userAgent = req.body.user_agent || req.headers['user-agent'] || DEFAULT_UA;
        const proxyAgent = proxy ? new HttpsProxyAgent(proxy) : undefined;
        
        const { cookieString, csrfToken } = formatCookies(session);
        const login = await getPinterestUsername(cookieString, csrfToken, proxyAgent, userAgent);
        
        if (!login) return res.status(400).json({ error: "Не удалось получить логин. Проверьте куки или прокси." });
        
        const token = crypto.randomBytes(16).toString('hex');
        const sessionJson = (typeof session === 'string' && session.startsWith('[')) ? JSON.parse(session) : session;
        
        await supabase.from('pinterest_accounts').upsert({ login, token, session: sessionJson, proxy, user_agent: userAgent });
        console.log(`✅ Аккаунт ${login} добавлен в БД!`);
        res.json({ status: "success", login, token });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/account/update', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { login, token, session, user_agent } = data;
        const proxy = req.headers['x-proxy'] || null;
        
        const { data: acc } = await supabase.from('pinterest_accounts').select('login').eq('login', login).eq('token', token).single();
        if (!acc) return res.status(401).json({ error: "Неверный логин или токен" });
        
        const updateData = { session };
        if (proxy) updateData.proxy = proxy;
        if (user_agent) updateData.user_agent = user_agent;

        await supabase.from('pinterest_accounts').update(updateData).eq('login', login);
        res.json({ status: "success", message: "Обновлено" });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/account/delete', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        await supabase.from('pinterest_accounts').delete().eq('login', data.login).eq('token', data.token);
        res.json({ status: "success" });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/account/token', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { data: acc } = await supabase.from('pinterest_accounts').select('token').eq('login', data.login).single();
        if (!acc) return res.status(404).json({ error: "Не найден" });
        res.json({ login: data.login, token: acc.token });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/account/info', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { data: acc } = await supabase.from('pinterest_accounts').select('*').eq('login', data.login).eq('token', data.token).single();
        if (!acc) return res.status(401).json({ error: "Ошибка токена" });
        res.json({ status: "success", db_info: { login: acc.login, proxy: acc.proxy, user_agent: acc.user_agent } });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/account/changetoken', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const newToken = crypto.randomBytes(16).toString('hex');
        await supabase.from('pinterest_accounts').update({ token: newToken }).eq('login', data.login);
        res.json({ status: "success", login: data.login, new_token: newToken });
    } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/pin/create', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { username, token, board_id, title, description, link, image, proxy: reqProxy } = data;
        
        const { data: acc } = await supabase.from('pinterest_accounts').select('*').eq('login', username).eq('token', token).single();
        if (!acc) return res.status(401).json({ error: "Ошибка токена" });
        
        const { cookieString, csrfToken } = formatCookies(acc.session);
        const activeProxy = reqProxy || acc.proxy;
        const httpsAgent = activeProxy ? new HttpsProxyAgent(activeProxy) : undefined;
        
        const headers = buildHeaders(cookieString, csrfToken, acc.user_agent, 'https://www.pinterest.com/pin-creation/tool/');
        const client = axios.create({ httpsAgent, headers });
        
        const payloadData = { options: { board_id, description, link, title, image_url: image }, context: {} };
        const formData = new URLSearchParams();
        formData.append('source_url', '/pin-creation/tool/');
        formData.append('data', JSON.stringify(payloadData));
        
        const response = await client.post('https://www.pinterest.com/resource/PinResource/create/', formData.toString());
        res.json({ status: "success", pin_id: response.data.resource_response.data.id });
    } catch (error) { res.status(500).json({ error: error?.response?.data || error.message }); }
});

app.post('/pin/save', async (req, res) => {
    try {
        const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        const { username, token, board_id, pin_id, proxy: reqProxy } = data;
        
        const { data: acc } = await supabase.from('pinterest_accounts').select('*').eq('login', username).eq('token', token).single();
        if (!acc) return res.status(401).json({ error: "Ошибка токена" });
        
        const { cookieString, csrfToken } = formatCookies(acc.session);
        const activeProxy = reqProxy || acc.proxy;
        const httpsAgent = activeProxy ? new HttpsProxyAgent(activeProxy) : undefined;
        
        const headers = buildHeaders(cookieString, csrfToken, acc.user_agent, `https://www.pinterest.com/pin/${pin_id}/`);
        const client = axios.create({ httpsAgent, headers });
        
        const payloadData = { options: { board_id, pin_id }, context: {} };
        const formData = new URLSearchParams();
        formData.append('source_url', `/pin/${pin_id}/`);
        formData.append('data', JSON.stringify(payloadData));
        
        const response = await client.post('https://www.pinterest.com/resource/RepinResource/create/', formData.toString());
        res.json({ status: "success", pin_id: response.data.resource_response.data.id });
    } catch (error) { res.status(500).json({ error: error?.response?.data || error.message }); }
});

const PORT = 3000;
app.listen(PORT, () => console.log(`🚀 ApiPin ИСПРАВЛЕН И ГОТОВ К РАБОТЕ (Внутренний порт ${PORT})`));

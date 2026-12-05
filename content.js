(function () {
    'use strict';

    const isFirefoxApi = typeof browser !== 'undefined' && Boolean(browser.storage);
    const storageApi = isFirefoxApi ? browser.storage : (typeof chrome !== 'undefined' ? chrome.storage : null);

    let blockedChannels = [];
    let muteWords = [];
    let blockAnonymous = false;
    let autoFillPages = true;
    let settingsLoaded = false;
    let processTimer = null;
    let lastUrl = window.location.href;
    const DEBUG = false;

    const MAX_AUTOFILL_PAGES = 3;
    const AUTOFILL_FETCH_INTERVAL_MS = 400;

    // ページ詰め用の状態（URL遷移ごとにリセット）
    const fillState = {
        url: window.location.href,
        isFilling: false,
        exhausted: false,
        fetchedCount: 0,
        nextPage: null,
        lastFetchAt: 0
    };

    function log(...args) {
        if (DEBUG) console.log('[NicoBlocker]', ...args);
    }

    function storageGet(keys) {
        if (!storageApi) return Promise.resolve({});
        if (isFirefoxApi) {
            return storageApi.local.get(keys).then((res) => res || {}).catch(() => ({}));
        }
        return new Promise((resolve) => {
            try {
                storageApi.local.get(keys, (result) => {
                    resolve(result || {});
                });
            } catch (e) {
                resolve({});
            }
        });
    }

    function storageSet(items) {
        if (!storageApi) return Promise.resolve();
        if (isFirefoxApi) {
            return storageApi.local.set(items).catch(() => {});
        }
        return new Promise((resolve) => {
            try {
                storageApi.local.set(items, () => {
                    resolve();
                });
            } catch (e) {
                resolve();
            }
        });
    }

    // 明確に単一の動画カードを示す既知セレクタ（広すぎる汎用セレクタは除外）
    const KNOWN_CARD_SELECTORS = [
        '.VideoList-item',
        '.NC-VideoCard',
        '.RankingMainVideo',
        '.RankingBaseItem',
        '.SeriesVideoList-item',
        '.SearchResult-item',
        'li[data-video-id]',
        '.mk-video-card-container',
        '.VideoIntroduction-item',
        '.TimelineItem',
        '.VideoItem',
        '.video-item',
        '[data-video-id]'
    ];

    const FORBIDDEN_TAGS = new Set([
        'HTML', 'BODY', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'FORM', 'TABLE', 'TBODY', 'THEAD'
    ]);

    const FORBIDDEN_IDS = new Set([
        'root', 'app', '__next', 'page_top', 'siteHeader', 'js-app'
    ]);

    const VIDEO_LINK_SELECTOR = 'a[href*="/watch/"], a[href*="/shorts/"]';
    const USER_LINK_SELECTOR = 'a[href*="/user/"], a[href*="/ch/"], a[href*="/channel/"], a[href*="ch.nicovideo.jp/"]';
    const IGNORED_LINK_NAMES = /^(動画|生放送|イラスト|マンガ|記事|すべて|動画投稿|コンテンツ投稿|生放送予約・開始|生放送予約開始|マイリスト|フォロー|フォロワー|ニコニ広告|ギフト|表示切替|投稿動画|シリーズ|チャンネル|ユーザー|プロフィール|ホーム)$/;

    function extractVideoIdFromHref(href) {
        if (!href) return null;
        const match = href.match(/\/(?:watch|shorts)\/([a-zA-Z0-9]+)/);
        return match ? match[1] : null;
    }

    function extractChannelIdFromHref(href) {
        if (!href) return null;
        const pathMatch = href.match(/\/(user|ch|channel)\/([^\/?#]+)/);
        if (pathMatch) {
            const kind = pathMatch[1] === 'channel' ? 'ch' : pathMatch[1];
            const slug = pathMatch[2];
            if (slug && slug !== 'top' && slug !== 'index') {
                return `${kind}/${slug}`;
            }
        }
        const subMatch = href.match(/ch\.nicovideo\.jp\/([^\/?#]+)/);
        if (subMatch) {
            const slug = subMatch[1];
            if (slug && !['search', 'ranking', 'portal', 'my', 'tool', 'help'].includes(slug)) {
                return `ch/${slug}`;
            }
        }
        return null;
    }

    function getUniqueVideoIds(element) {
        const ids = new Set();
        const links = element.querySelectorAll(VIDEO_LINK_SELECTOR);
        for (const link of links) {
            const id = extractVideoIdFromHref(link.getAttribute('href'));
            if (id) {
                ids.add(id);
                if (ids.size > 1) return ids;
            }
        }
        return ids;
    }

    function getFirstVideoId(element) {
        const links = element.querySelectorAll(VIDEO_LINK_SELECTOR);
        for (const link of links) {
            const id = extractVideoIdFromHref(link.getAttribute('href'));
            if (id) return id;
        }
        return null;
    }

    function getUniqueChannelIds(element) {
        const ids = new Set();
        const links = element.querySelectorAll(USER_LINK_SELECTOR);
        for (const link of links) {
            const id = extractChannelIdFromHref(link.getAttribute('href'));
            if (id) {
                ids.add(id);
                if (ids.size > 1) return ids;
            }
        }
        return ids;
    }

    // ページ構造や複数動画を含むコンテナを誤って非表示にしないための安全チェック
    function isSafeContainer(element, isOffscreen = false) {
        if (!element || element.nodeType !== 1) return false;
        if (FORBIDDEN_TAGS.has(element.tagName)) return false;
        if (element.id && FORBIDDEN_IDS.has(element.id)) return false;

        // 動画視聴ページのメインプレイヤーやアプリ本体を誤爆しない
        if (element.matches && element.matches('[class*="WatchAppContainer"], [class*="MainVideoPlayer"], [class*="VideoPlayer"]')) {
            return false;
        }
        if (element.querySelector('video, #js-initial-watch-data')) {
            return false;
        }

        // ユニークな動画IDが2つ以上含まれていたらリスト/セクション全体なので絶対にNG
        if (getUniqueVideoIds(element).size > 1) return false;

        // 異なる投稿者IDが2つ以上含まれていたらリスト全体なので絶対にNG
        if (getUniqueChannelIds(element).size > 1) return false;

        // 画面全体を覆うような巨大要素は安全のためスキップ
        if (!isOffscreen && typeof element.getBoundingClientRect === 'function') {
            const rect = element.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                if (rect.width >= window.innerWidth * 0.95 && rect.height >= window.innerHeight * 0.85) {
                    return false;
                }
            }
        }

        return true;
    }

    // グリッド/リストの空セルが残らないよう、単一子ラッパーなら外側のリストアイテムまで昇格させる
    function promoteToGridOrListItem(candidate, isOffscreen = false) {
        let current = candidate;
        let steps = 0;
        while (current && current.parentElement && steps < 5) {
            const parent = current.parentElement;
            if (FORBIDDEN_TAGS.has(parent.tagName) || (parent.id && FORBIDDEN_IDS.has(parent.id))) {
                break;
            }
            // 親が単一要素ラッパー（子要素が1つだけ）かつ安全な単一動画コンテナなら昇格
            if (parent.children.length === 1 && isSafeContainer(parent, isOffscreen)) {
                current = parent;
                steps++;
                continue;
            }
            // 親の直下がリストアイテム（LI / ARTICLE）で、かつ安全な単一動画コンテナなら昇格
            if ((parent.tagName === 'LI' || parent.tagName === 'ARTICLE') && isSafeContainer(parent, isOffscreen)) {
                current = parent;
                steps++;
                continue;
            }
            break;
        }
        return current;
    }

    // 動画リンクを起点に、その動画1件だけを包むカード(コンテナ)を安全に特定する
    function findVideoContainer(videoLink, isOffscreen = false) {
        const targetVideoId = extractVideoIdFromHref(videoLink.getAttribute('href'));
        if (!targetVideoId) return null;

        // 1. 既知の動画カードセレクタを優先確認
        for (const sel of KNOWN_CARD_SELECTORS) {
            const candidate = videoLink.closest(sel);
            if (candidate && isSafeContainer(candidate, isOffscreen)) {
                // もしこの候補内にユーザーリンクがなく、1つ上の親にはユーザーリンクがあり、かつ安全な単一動画コンテナならそちらを採用
                if (!candidate.querySelector(USER_LINK_SELECTOR) && candidate.parentElement) {
                    const parent = candidate.parentElement;
                    if (isSafeContainer(parent, isOffscreen) && parent.querySelector(USER_LINK_SELECTOR)) {
                        return promoteToGridOrListItem(parent, isOffscreen);
                    }
                }
                return promoteToGridOrListItem(candidate, isOffscreen);
            }
        }

        // 2. 構造ベースで単一動画カードの境界を特定する（ハッシュ化クラス名・ランキング新UI対応）
        // 親を辿り、ユニーク動画IDが2件以上になる直前の要素を「1件分の動画カード」とみなす
        let current = videoLink.parentElement;
        let bestCandidate = null;
        let depth = 0;

        while (current && depth < 10) {
            if (FORBIDDEN_TAGS.has(current.tagName) || (current.id && FORBIDDEN_IDS.has(current.id))) {
                break;
            }

            const videoIds = getUniqueVideoIds(current);
            if (videoIds.size > 1) {
                // 親に上がったら複数動画を含んでしまった -> 直前までが単一カード境界
                break;
            }

            if (isSafeContainer(current, isOffscreen)) {
                bestCandidate = current;

                if (current.tagName === 'LI' || current.tagName === 'ARTICLE' || current.getAttribute('role') === 'listitem') {
                    return promoteToGridOrListItem(current, isOffscreen);
                }
            }

            current = current.parentElement;
            depth++;
        }

        return bestCandidate ? promoteToGridOrListItem(bestCandidate, isOffscreen) : null;
    }

    // 動画リンクがないユーザー一覧等でのコンテナ特定
    function findUserContainer(userLink) {
        for (const sel of KNOWN_CARD_SELECTORS) {
            const candidate = userLink.closest(sel);
            if (candidate && isSafeContainer(candidate)) {
                return candidate;
            }
        }

        let current = userLink.parentElement;
        let depth = 0;
        while (current && depth < 6) {
            if (FORBIDDEN_TAGS.has(current.tagName) || (current.id && FORBIDDEN_IDS.has(current.id))) {
                break;
            }
            if (getUniqueChannelIds(current).size > 1 || getUniqueVideoIds(current).size > 1) {
                break;
            }
            if ((current.tagName === 'LI' || current.tagName === 'ARTICLE') && isSafeContainer(current)) {
                return current;
            }
            current = current.parentElement;
            depth++;
        }
        return null;
    }

    // コンテナ内の投稿者(ユーザー/チャンネル)情報を取得
    function getChannelInfo(container) {
        try {
            const links = container.querySelectorAll(USER_LINK_SELECTOR);
            for (const link of links) {
                const href = link.getAttribute('href');
                const id = extractChannelIdFromHref(href);
                if (!id) continue;

                let name = link.textContent.trim();
                if (!name) {
                    const img = link.querySelector('img');
                    if (img && img.alt) name = img.alt.trim();
                }
                if (!name && link.title) {
                    name = link.title.trim();
                }
                if (!name) name = id;

                const normalizedName = name.replace(/\s+/g, '');
                if (IGNORED_LINK_NAMES.test(normalizedName)) {
                    continue;
                }

                return { id, name, element: link };
            }

            // リンクがない場合でも投稿者名テキスト要素があれば名前だけ取得（ランキング等での名前ブロック対応）
            const ownerEl = container.querySelector(
                '[class*="OwnerName"], [class*="ownerName"], [class*="owner-name"], ' +
                '[class*="UserName"], [class*="userName"], [class*="user-name"], ' +
                '[class*="ChannelName"], [class*="channelName"], [class*="channel-name"], ' +
                '[class*="AuthorName"], [class*="authorName"]'
            );
            if (ownerEl) {
                const name = ownerEl.textContent.trim();
                if (name && !IGNORED_LINK_NAMES.test(name.replace(/\s+/g, ''))) {
                    return { id: null, name, element: null };
                }
            }
        } catch (e) {
            // DOM access error suppression
        }
        return null;
    }

    // 動画タイトルを取得
    function getVideoTitle(container) {
        const watchLinks = container.querySelectorAll(VIDEO_LINK_SELECTOR);
        for (const watchLink of watchLinks) {
            if (watchLink.title && watchLink.title.trim()) {
                return watchLink.title.trim();
            }
            const text = watchLink.textContent.trim();
            if (text.length > 0) {
                return text;
            }
            const img = watchLink.querySelector('img');
            if (img && img.alt && img.alt.trim()) {
                return img.alt.trim();
            }
        }

        const titleEl = container.querySelector(
            '.VideoItem-title, .NC-VideoCard-title, .VideoList-title, .RankingMainVideo-title, ' +
            '[class*="VideoTitle"], [class*="videoTitle"], [class*="Title"], h2, h3'
        );
        if (titleEl && titleEl.textContent) {
            return titleEl.textContent.trim();
        }
        return '';
    }

    function blockChannel(id, name) {
        if (!id) return;
        const targetName = name || id;
        if (confirm(`【NicoVideoBlocker】\n\nチャンネル/ユーザー: "${targetName}"\nID: ${id}\n\nこのチャンネルをブロックしますか？`)) {
            storageGet(['blockedChannels']).then((result) => {
                const list = Array.isArray(result.blockedChannels) ? result.blockedChannels : [];
                if (!list.includes(id)) {
                    list.push(id);
                    storageSet({ blockedChannels: list }).then(() => {
                        blockedChannels = list;
                        log('ブロック追加:', id);
                        processVideos();
                    });
                }
            });
        }
    }

    // ブロックボタン注入
    function injectButton(info) {
        if (!info || !info.id || !info.element || !info.element.parentNode) return;
        if (info.element.offsetParent === null) return;
        if (info.element.dataset.nicoBlockProcessed === 'true') return;

        if (info.element.nextElementSibling && info.element.nextElementSibling.classList.contains('nico-blocker-btn')) {
            info.element.dataset.nicoBlockProcessed = 'true';
            return;
        }

        const btn = document.createElement('span');
        btn.className = 'nico-blocker-btn';
        btn.textContent = '🚫';
        btn.title = `ブロック: ${info.name}`;
        Object.assign(btn.style, {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            marginLeft: '4px',
            cursor: 'pointer',
            background: 'rgba(0,0,0,0.05)',
            border: '1px solid rgba(0,0,0,0.1)',
            color: '#666',
            fontSize: '12px',
            width: '20px',
            height: '20px',
            borderRadius: '50%',
            lineHeight: '1',
            zIndex: '100',
            userSelect: 'none',
            verticalAlign: 'middle'
        });

        btn.addEventListener('mouseenter', () => {
            btn.style.background = 'rgba(255,0,0,0.1)';
            btn.style.color = 'red';
            btn.style.borderColor = 'red';
        });
        btn.addEventListener('mouseleave', () => {
            btn.style.background = 'rgba(0,0,0,0.05)';
            btn.style.color = '#666';
            btn.style.borderColor = 'rgba(0,0,0,0.1)';
        });
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            blockChannel(info.id, info.name);
        });

        try {
            if (info.element.nextSibling) {
                info.element.parentNode.insertBefore(btn, info.element.nextSibling);
            } else {
                info.element.parentNode.appendChild(btn);
            }
            info.element.dataset.nicoBlockProcessed = 'true';
        } catch (e) {
            // ignore DOM insertion errors
        }
    }

    // 仕様上、動画カード内に投稿者リンクが表示されないことが多いページかどうか判定
    function isOwnerOmittedPage() {
        const host = window.location.hostname;
        const path = window.location.pathname;
        return (
            host === 'ch.nicovideo.jp' ||
            path === '/' ||
            path.startsWith('/video_top') ||
            path.startsWith('/ranking') ||
            path.startsWith('/user/') ||
            path.startsWith('/mylist/') ||
            path.startsWith('/series/') ||
            path.startsWith('/watch/') ||
            path.startsWith('/my')
        );
    }

    // 次ページからの自動補充（ページ詰め）が有効なページか判定
    function isPaginatedListPage() {
        const path = window.location.pathname;
        if (path.startsWith('/search/') || path.startsWith('/tag/')) {
            return true;
        }
        // その他でも明示的な page= ページャーリンクがあれば対象にする
        return Boolean(document.querySelector('a[rel="next"], a[href*="page="]'));
    }

    function hideContainer(container, reason) {
        if (container.dataset.nicoBlockerHidden !== 'true') {
            container.dataset.nicoBlockerHidden = 'true';
            container.style.setProperty('display', 'none', 'important');
            log(`Hide [${reason}]`, container);
        }
    }

    function showContainer(container) {
        if (container.dataset.nicoBlockerHidden === 'true') {
            container.style.removeProperty('display');
            delete container.dataset.nicoBlockerHidden;
        }
    }

    function isChannelBlocked(info) {
        if (!info) return false;
        if (info.id && blockedChannels.includes(info.id)) return true;
        if (info.name && blockedChannels.includes(info.name)) return true;
        return false;
    }

    function isGuestName(name) {
        if (!name) return false;
        const trimmed = name.trim().toLowerCase();
        return trimmed === 'ゲスト' || trimmed === 'guest';
    }

    function evaluateBlock(container, hasVideoLink, info, canJudgeAnonymousByMissingLink) {
        if (muteWords.length > 0) {
            const videoTitle = getVideoTitle(container);
            if (videoTitle) {
                const lowerTitle = videoTitle.toLowerCase();
                const triggeredWord = muteWords.find((word) => word && lowerTitle.includes(word.toLowerCase()));
                if (triggeredWord) {
                    return { shouldBlock: true, reason: `Mute Word: ${triggeredWord}` };
                }
            }
        }

        if (info) {
            if (isChannelBlocked(info)) {
                return { shouldBlock: true, reason: `Blocked: ${info.name || info.id}` };
            }
            if (blockAnonymous && isGuestName(info.name)) {
                return { shouldBlock: true, reason: 'Guest Name' };
            }
        } else if (blockAnonymous && hasVideoLink && canJudgeAnonymousByMissingLink) {
            return { shouldBlock: true, reason: 'Anonymous (No User Link)' };
        }

        return { shouldBlock: false, reason: '' };
    }

    function removeAllFilledItems() {
        document.querySelectorAll('[data-nico-blocker-filled="true"]').forEach((el) => {
            el.remove();
        });
    }

    function resetFillState(newUrl) {
        removeAllFilledItems();
        fillState.url = newUrl;
        fillState.isFilling = false;
        fillState.exhausted = false;
        fillState.fetchedCount = 0;
        fillState.nextPage = null;
        fillState.lastFetchAt = 0;
    }

    function getCurrentPageNumber() {
        try {
            const url = new URL(window.location.href);
            const p = parseInt(url.searchParams.get('page') || '1', 10);
            return Number.isFinite(p) && p >= 1 ? p : 1;
        } catch (e) {
            return 1;
        }
    }

    function buildPageUrl(pageNum) {
        try {
            const url = new URL(window.location.href);
            url.searchParams.set('page', String(pageNum));
            return url.toString();
        } catch (e) {
            return null;
        }
    }

    function hydrateLazyImages(container) {
        container.querySelectorAll('img').forEach((img) => {
            const currentSrc = img.getAttribute('src') || '';
            const lazySrc = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src');
            if (lazySrc && (!currentSrc || currentSrc.startsWith('data:'))) {
                img.setAttribute('src', lazySrc);
            }
            img.removeAttribute('loading');
        });
    }

    function findMainVideoListParent(entries) {
        const parentCounts = new Map();
        for (const entry of entries) {
            if (!entry.hasVideoLink) continue;
            const parent = entry.container.parentElement;
            if (!parent) continue;
            parentCounts.set(parent, (parentCounts.get(parent) || 0) + 1);
        }

        let bestParent = null;
        let maxCount = 0;
        for (const [parent, count] of parentCounts.entries()) {
            if (count > maxCount) {
                maxCount = count;
                bestParent = parent;
            }
        }
        return maxCount >= 2 ? bestParent : null;
    }

    function trimExcessFilledItems(listParent, maxAllowed) {
        const filled = Array.from(listParent.querySelectorAll(':scope > [data-nico-blocker-filled="true"]'));
        const visibleFilled = filled.filter((el) => el.dataset.nicoBlockerHidden !== 'true');
        if (visibleFilled.length > maxAllowed) {
            const excess = visibleFilled.length - maxAllowed;
            for (let i = visibleFilled.length - 1; i >= visibleFilled.length - excess; i--) {
                visibleFilled[i].remove();
            }
        }
    }

    function formatDuration(seconds) {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        if (h > 0) {
            return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    function formatCount(num) {
        const n = Number(num) || 0;
        if (n >= 10000) {
            return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万`;
        }
        return n.toLocaleString('ja-JP');
    }

    function formatRegisteredAt(isoStr) {
        if (!isoStr) return '';
        const d = new Date(isoStr);
        if (Number.isNaN(d.getTime())) return '';
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}/${m}/${day}`;
    }

    function extractSearchItemsFromDocument(doc) {
        const meta = doc.querySelector('meta[name="server-response"]');
        if (!meta) return null;
        const content = meta.getAttribute('content');
        if (!content) return null;

        try {
            const json = JSON.parse(content);
            const response = json && json.data && json.data.response;
            if (!response) return null;

            if (
                response.$getSearchVideoV2 &&
                response.$getSearchVideoV2.data &&
                Array.isArray(response.$getSearchVideoV2.data.items)
            ) {
                return response.$getSearchVideoV2.data.items;
            }

            // 将来のキー名変更にも対応できるよう response 直下の items 配列を探索
            for (const key of Object.keys(response)) {
                const entry = response[key];
                if (entry && entry.data && Array.isArray(entry.data.items) && entry.data.items.length > 0 && entry.data.items[0].id) {
                    return entry.data.items;
                }
            }
        } catch (e) {
            log('server-response JSON パース失敗:', e);
        }
        return null;
    }

    function getOwnerInfoFromItem(item) {
        const owner = item && item.owner;
        if (!owner || owner.visibility === 'hidden') return null;
        const rawId = owner.id ? String(owner.id) : null;
        const ownerType = owner.ownerType || owner.type || (item.isChannelVideo ? 'channel' : 'user');
        const id = rawId ? `${ownerType === 'channel' ? 'ch' : 'user'}/${rawId}` : null;
        const name = owner.name ? String(owner.name).trim() : (id || '');
        if (!id && !name) return null;

        let href = null;
        if (rawId) {
            href = ownerType === 'channel'
                ? `https://ch.nicovideo.jp/${rawId}`
                : `https://www.nicovideo.jp/user/${rawId}`;
        }
        return { id, name, href, iconUrl: owner.iconUrl || null };
    }

    function evaluateSearchItemBlock(item, ownerInfo, canJudgeAnonymousByMissingLink) {
        const title = item && item.title ? String(item.title) : '';
        if (muteWords.length > 0 && title) {
            const lowerTitle = title.toLowerCase();
            const triggeredWord = muteWords.find((word) => word && lowerTitle.includes(word.toLowerCase()));
            if (triggeredWord) {
                return { shouldBlock: true, reason: `Mute Word: ${triggeredWord}` };
            }
        }

        if (ownerInfo) {
            if (isChannelBlocked(ownerInfo)) {
                return { shouldBlock: true, reason: `Blocked: ${ownerInfo.name || ownerInfo.id}` };
            }
            if (blockAnonymous && isGuestName(ownerInfo.name)) {
                return { shouldBlock: true, reason: 'Guest Name' };
            }
        } else if (blockAnonymous && canJudgeAnonymousByMissingLink) {
            return { shouldBlock: true, reason: 'Anonymous (Hidden Owner)' };
        }

        return { shouldBlock: false, reason: '' };
    }

    function isHorizontalListLayout(listParent) {
        const firstOriginal = Array.from(listParent.children).find(
            (el) => el.dataset.nicoBlockerFilled !== 'true' && el.dataset.nicoBlockerHidden !== 'true'
        );
        const parentRect = listParent.getBoundingClientRect();
        if (firstOriginal && parentRect.width > 0) {
            const cardRect = firstOriginal.getBoundingClientRect();
            if (cardRect.width > 0 && cardRect.width >= parentRect.width * 0.65) {
                return true;
            }
        }
        return false;
    }

    function createFilledVideoCard(item, ownerInfo, sourcePage, listParent) {
        const isListLayout = isHorizontalListLayout(listParent);
        const tagName = listParent.tagName === 'UL' || listParent.tagName === 'OL' ? 'li' : 'div';
        const card = document.createElement(tagName);
        card.dataset.nicoBlockerFilled = 'true';
        card.dataset.nicoBlockerSourcePage = String(sourcePage);
        card.dataset.videoId = item.id;

        Object.assign(card.style, {
            display: 'flex',
            flexDirection: isListLayout ? 'row' : 'column',
            gap: isListLayout ? '14px' : '8px',
            padding: isListLayout ? '10px 0' : '4px',
            borderBottom: isListLayout ? '1px solid rgba(128,128,128,0.2)' : 'none',
            boxSizing: 'border-box',
            minWidth: '0',
            width: '100%'
        });

        const watchUrl = `https://www.nicovideo.jp/watch/${item.id}`;
        const thumbUrl =
            (item.thumbnail && (item.thumbnail.nHdUrl || item.thumbnail.largeUrl || item.thumbnail.middleUrl || item.thumbnail.listingUrl || item.thumbnail.url)) || '';

        // サムネイル領域
        const thumbLink = document.createElement('a');
        thumbLink.href = watchUrl;
        thumbLink.title = item.title || '';
        Object.assign(thumbLink.style, {
            position: 'relative',
            display: 'block',
            flexShrink: '0',
            width: isListLayout ? '220px' : '100%',
            aspectRatio: '16 / 9',
            borderRadius: '8px',
            overflow: 'hidden',
            backgroundColor: 'rgba(128,128,128,0.18)',
            textDecoration: 'none'
        });

        if (thumbUrl) {
            const img = document.createElement('img');
            img.src = thumbUrl;
            img.alt = item.title || '';
            Object.assign(img.style, {
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                display: 'block'
            });
            thumbLink.appendChild(img);
        }

        // ページ詰めバッジ
        const pageBadge = document.createElement('span');
        pageBadge.textContent = `P${sourcePage}`;
        pageBadge.title = `自動ページ詰め (${sourcePage}ページ目から補充)`;
        Object.assign(pageBadge.style, {
            position: 'absolute',
            top: '6px',
            left: '6px',
            padding: '1px 5px',
            borderRadius: '4px',
            backgroundColor: 'rgba(0,0,0,0.65)',
            color: '#fff',
            fontSize: '11px',
            fontWeight: '600',
            lineHeight: '1.4'
        });
        thumbLink.appendChild(pageBadge);

        // 再生時間バッジ
        if (item.duration !== undefined && item.duration !== null) {
            const durBadge = document.createElement('span');
            durBadge.textContent = formatDuration(item.duration);
            Object.assign(durBadge.style, {
                position: 'absolute',
                right: '6px',
                bottom: '6px',
                padding: '1px 5px',
                borderRadius: '4px',
                backgroundColor: 'rgba(0,0,0,0.75)',
                color: '#fff',
                fontSize: '11px',
                fontWeight: '600',
                lineHeight: '1.4'
            });
            thumbLink.appendChild(durBadge);
        }

        card.appendChild(thumbLink);

        // メタ情報領域
        const metaBox = document.createElement('div');
        Object.assign(metaBox.style, {
            display: 'flex',
            flexDirection: 'column',
            gap: '5px',
            minWidth: '0',
            flex: '1'
        });

        const titleLink = document.createElement('a');
        titleLink.href = watchUrl;
        titleLink.title = item.title || '';
        titleLink.textContent = item.title || item.id;
        Object.assign(titleLink.style, {
            color: 'inherit',
            textDecoration: 'none',
            fontWeight: '600',
            fontSize: isListLayout ? '15px' : '14px',
            lineHeight: '1.4',
            display: '-webkit-box',
            webkitLineClamp: '2',
            webkitBoxOrient: 'vertical',
            overflow: 'hidden',
            wordBreak: 'break-word'
        });
        metaBox.appendChild(titleLink);

        // 投稿者行
        if (ownerInfo && ownerInfo.name) {
            const ownerRow = document.createElement('div');
            Object.assign(ownerRow.style, {
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                fontSize: '12px',
                opacity: '0.85',
                minWidth: '0'
            });

            if (ownerInfo.iconUrl) {
                const icon = document.createElement('img');
                icon.src = ownerInfo.iconUrl;
                icon.alt = '';
                Object.assign(icon.style, {
                    width: '18px',
                    height: '18px',
                    borderRadius: '50%',
                    objectFit: 'cover',
                    flexShrink: '0'
                });
                ownerRow.appendChild(icon);
            }

            if (ownerInfo.href) {
                const ownerLink = document.createElement('a');
                ownerLink.href = ownerInfo.href;
                ownerLink.textContent = ownerInfo.name;
                Object.assign(ownerLink.style, {
                    color: 'inherit',
                    textDecoration: 'none',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                });
                ownerRow.appendChild(ownerLink);
            } else {
                const ownerSpan = document.createElement('span');
                ownerSpan.textContent = ownerInfo.name;
                ownerRow.appendChild(ownerSpan);
            }

            metaBox.appendChild(ownerRow);
        }

        // カウント・投稿日行
        const statsParts = [];
        if (item.count) {
            if (item.count.view !== undefined) statsParts.push(`再生 ${formatCount(item.count.view)}`);
            if (item.count.comment !== undefined) statsParts.push(`コメ ${formatCount(item.count.comment)}`);
            if (item.count.mylist !== undefined) statsParts.push(`マイリス ${formatCount(item.count.mylist)}`);
        }
        const dateStr = formatRegisteredAt(item.registeredAt);
        if (dateStr) statsParts.push(dateStr);

        if (statsParts.length > 0) {
            const statsDiv = document.createElement('div');
            statsDiv.textContent = statsParts.join(' · ');
            Object.assign(statsDiv.style, {
                fontSize: '11px',
                opacity: '0.7',
                lineHeight: '1.4'
            });
            metaBox.appendChild(statsDiv);
        }

        card.appendChild(metaBox);
        return card;
    }

    async function autoFillHiddenVideos(listParent, hiddenOriginalCount, canJudgeAnonymousByMissingLink) {
        if (!autoFillPages || !listParent || !isPaginatedListPage()) return;

        const currentUrl = window.location.href;
        if (fillState.url !== currentUrl) {
            resetFillState(currentUrl);
        }

        const existingFilled = Array.from(listParent.querySelectorAll(':scope > [data-nico-blocker-filled="true"]'));
        const visibleFilledCount = existingFilled.filter((el) => el.dataset.nicoBlockerHidden !== 'true').length;

        // ブロック解除等で補充が余剰になったら末尾から削る
        if (visibleFilledCount > hiddenOriginalCount) {
            trimExcessFilledItems(listParent, hiddenOriginalCount);
            return;
        }

        const needed = hiddenOriginalCount - visibleFilledCount;
        if (needed <= 0) return;
        if (fillState.isFilling || fillState.exhausted || fillState.fetchedCount >= MAX_AUTOFILL_PAGES) return;

        const now = Date.now();
        if (now - fillState.lastFetchAt < AUTOFILL_FETCH_INTERVAL_MS) {
            scheduleProcess(AUTOFILL_FETCH_INTERVAL_MS);
            return;
        }

        if (fillState.nextPage === null) {
            fillState.nextPage = getCurrentPageNumber() + 1;
        }

        const targetPage = fillState.nextPage;
        const targetUrl = buildPageUrl(targetPage);
        if (!targetUrl) {
            fillState.exhausted = true;
            return;
        }

        fillState.isFilling = true;
        fillState.lastFetchAt = now;

        try {
            log(`ページ詰め取得: page=${targetPage} (不足 ${needed} 件)`);
            const response = await fetch(targetUrl, {
                credentials: 'same-origin',
                headers: { 'Accept': 'text/html,application/xhtml+xml' }
            });

            if (window.location.href !== currentUrl || !autoFillPages) {
                return;
            }

            if (!response.ok) {
                fillState.exhausted = true;
                return;
            }

            const html = await response.text();
            if (window.location.href !== currentUrl || !autoFillPages) {
                return;
            }

            const parser = new DOMParser();
            const doc = parser.parseFromString(html, 'text/html');

            // 現在のリストにある動画IDを収集して重複を防ぐ
            const existingVideoIds = new Set();
            listParent.querySelectorAll(VIDEO_LINK_SELECTOR).forEach((link) => {
                const id = extractVideoIdFromHref(link.getAttribute('href'));
                if (id) existingVideoIds.add(id);
            });

            let addedCount = 0;
            let foundNewVideo = false;

            // 方式1: 新検索/タグページの <meta name="server-response"> JSON から取得
            const searchItems = extractSearchItemsFromDocument(doc);
            if (Array.isArray(searchItems) && searchItems.length > 0) {
                for (const item of searchItems) {
                    if (addedCount >= needed) break;
                    if (!item || !item.id || existingVideoIds.has(item.id)) continue;
                    foundNewVideo = true;

                    const ownerInfo = getOwnerInfoFromItem(item);
                    const result = evaluateSearchItemBlock(item, ownerInfo, canJudgeAnonymousByMissingLink);
                    if (result.shouldBlock) {
                        existingVideoIds.add(item.id);
                        continue;
                    }

                    const card = createFilledVideoCard(item, ownerInfo, targetPage, listParent);
                    listParent.appendChild(card);
                    existingVideoIds.add(item.id);
                    addedCount++;

                    const cardInfo = getChannelInfo(card);
                    if (cardInfo && cardInfo.id && cardInfo.element) {
                        injectButton(cardInfo);
                    }
                }
            } else {
                // 方式2: 従来のSSR HTMLページからのフォールバック抽出
                const nextContainers = new Set();
                doc.querySelectorAll(VIDEO_LINK_SELECTOR).forEach((vlink) => {
                    const container = findVideoContainer(vlink, true);
                    if (container && !nextContainers.has(container)) {
                        nextContainers.add(container);
                    }
                });

                if (nextContainers.size === 0) {
                    fillState.exhausted = true;
                    return;
                }

                const nextParentCounts = new Map();
                nextContainers.forEach((c) => {
                    if (c.parentElement) {
                        nextParentCounts.set(c.parentElement, (nextParentCounts.get(c.parentElement) || 0) + 1);
                    }
                });
                let nextMainParent = null;
                let nextMaxCount = 0;
                nextParentCounts.forEach((cnt, parent) => {
                    if (cnt > nextMaxCount) {
                        nextMaxCount = cnt;
                        nextMainParent = parent;
                    }
                });

                const candidates = nextMainParent
                    ? Array.from(nextContainers).filter((c) => c.parentElement === nextMainParent)
                    : Array.from(nextContainers);

                for (const card of candidates) {
                    if (addedCount >= needed) break;

                    const videoId = getFirstVideoId(card);
                    if (!videoId || existingVideoIds.has(videoId)) continue;
                    foundNewVideo = true;

                    const info = getChannelInfo(card);
                    const result = evaluateBlock(card, true, info, canJudgeAnonymousByMissingLink);
                    if (result.shouldBlock) {
                        existingVideoIds.add(videoId);
                        continue;
                    }

                    const imported = document.importNode(card, true);
                    imported.dataset.nicoBlockerFilled = 'true';
                    imported.dataset.nicoBlockerSourcePage = String(targetPage);
                    hydrateLazyImages(imported);

                    listParent.appendChild(imported);
                    existingVideoIds.add(videoId);
                    addedCount++;

                    const importedInfo = getChannelInfo(imported);
                    if (importedInfo && importedInfo.id && importedInfo.element) {
                        injectButton(importedInfo);
                    }
                }
            }

            fillState.fetchedCount++;
            fillState.nextPage = targetPage + 1;

            if (!foundNewVideo) {
                fillState.exhausted = true;
            } else if (addedCount < needed && fillState.fetchedCount < MAX_AUTOFILL_PAGES) {
                scheduleProcess(AUTOFILL_FETCH_INTERVAL_MS);
            }
        } catch (e) {
            log('ページ詰めエラー:', e);
            fillState.exhausted = true;
        } finally {
            fillState.isFilling = false;
        }
    }

    function processVideos() {
        if (!settingsLoaded) return;
        if (!Array.isArray(blockedChannels)) blockedChannels = [];
        if (!Array.isArray(muteWords)) muteWords = [];

        if (window.location.href !== fillState.url) {
            resetFillState(window.location.href);
        }

        if (!autoFillPages) {
            removeAllFilledItems();
        }

        const ownerOmittedPage = isOwnerOmittedPage();
        const processedContainers = new Set();

        // 1. 動画リンクを起点に動画カードコンテナを収集
        const videoLinks = document.querySelectorAll(VIDEO_LINK_SELECTOR);
        videoLinks.forEach((vlink) => {
            const container = findVideoContainer(vlink);
            if (container && !processedContainers.has(container)) {
                processedContainers.add(container);
            }
        });

        // 2. 動画リンクがないユーザー一覧等（フォロー一覧など）にも対応
        const userLinks = document.querySelectorAll(USER_LINK_SELECTOR);
        userLinks.forEach((ulink) => {
            for (const c of processedContainers) {
                if (c.contains(ulink)) return;
            }
            const container = findUserContainer(ulink);
            if (container && !processedContainers.has(container)) {
                processedContainers.add(container);
            }
        });

        // 各コンテナの情報を先に解析し、このページ/一覧に投稿者リンクが存在するかを確認
        const entries = [];
        let videoContainerCount = 0;
        let videoContainerWithOwnerCount = 0;

        processedContainers.forEach((container) => {
            if (!isSafeContainer(container)) {
                showContainer(container);
                return;
            }
            const hasVideoLink = Boolean(container.querySelector(VIDEO_LINK_SELECTOR));
            const info = getChannelInfo(container);
            if (hasVideoLink) {
                videoContainerCount++;
                if (info) videoContainerWithOwnerCount++;
            }
            entries.push({ container, hasVideoLink, info });
        });

        const canJudgeAnonymousByMissingLink =
            !ownerOmittedPage &&
            videoContainerCount > 0 &&
            videoContainerWithOwnerCount > 0;

        // 3. コンテナごとにブロック判定・表示切り替え
        entries.forEach(({ container, hasVideoLink, info }) => {
            const { shouldBlock, reason } = evaluateBlock(
                container,
                hasVideoLink,
                info,
                canJudgeAnonymousByMissingLink
            );

            if (shouldBlock) {
                hideContainer(container, reason);
            } else {
                showContainer(container);
                if (info && info.id && info.element) {
                    injectButton(info);
                }
            }
        });

        // 4. 消滅した分のページ詰め（ページネーション付き一覧のみ）
        if (autoFillPages && isPaginatedListPage()) {
            const mainListParent = findMainVideoListParent(entries);
            if (mainListParent) {
                const hiddenOriginalCount = entries.filter(
                    (e) =>
                        e.hasVideoLink &&
                        e.container.parentElement === mainListParent &&
                        e.container.dataset.nicoBlockerFilled !== 'true' &&
                        e.container.dataset.nicoBlockerHidden === 'true'
                ).length;

                autoFillHiddenVideos(mainListParent, hiddenOriginalCount, canJudgeAnonymousByMissingLink);
            }
        }
    }

    function scheduleProcess(delay = 150) {
        if (processTimer) clearTimeout(processTimer);
        processTimer = setTimeout(() => {
            processTimer = null;
            processVideos();
        }, delay);
    }

    function loadSettings() {
        storageGet(['blockedChannels', 'muteWords', 'blockAnonymous', 'autoFillPages']).then((result) => {
            blockedChannels = Array.isArray(result.blockedChannels) ? result.blockedChannels : [];
            muteWords = Array.isArray(result.muteWords) ? result.muteWords : [];
            blockAnonymous = result.blockAnonymous !== undefined ? Boolean(result.blockAnonymous) : false;
            autoFillPages = result.autoFillPages !== undefined ? Boolean(result.autoFillPages) : true;
            settingsLoaded = true;
            log('設定読み込み:', { blockedChannels, muteWords, blockAnonymous, autoFillPages });
            processVideos();
        });
    }

    function isOnlyOwnMutation(mutations) {
        for (const m of mutations) {
            if (m.type !== 'childList') return false;
            for (const node of m.addedNodes) {
                const isOwn =
                    node.nodeType === 1 &&
                    (node.classList.contains('nico-blocker-btn') || node.dataset.nicoBlockerFilled === 'true');
                if (!isOwn) return false;
            }
            for (const node of m.removedNodes) {
                const isOwn =
                    node.nodeType === 1 &&
                    (node.classList.contains('nico-blocker-btn') || node.dataset.nicoBlockerFilled === 'true');
                if (!isOwn) return false;
            }
        }
        return true;
    }

    const observer = new MutationObserver((mutations) => {
        if (window.location.href !== lastUrl) {
            lastUrl = window.location.href;
            resetFillState(lastUrl);
            scheduleProcess(150);
            return;
        }
        if (isOnlyOwnMutation(mutations)) return;
        scheduleProcess(150);
    });

    function init() {
        if (document.body) {
            observer.observe(document.body, { childList: true, subtree: true });
            loadSettings();
        } else {
            document.addEventListener('DOMContentLoaded', () => {
                observer.observe(document.body, { childList: true, subtree: true });
                loadSettings();
            });
        }

        window.addEventListener('popstate', () => {
            if (window.location.href !== lastUrl) {
                lastUrl = window.location.href;
                resetFillState(lastUrl);
                scheduleProcess(150);
            }
        });
    }

    if (storageApi && storageApi.onChanged) {
        storageApi.onChanged.addListener((changes, area) => {
            if (area === 'local') {
                if (changes.blockedChannels) {
                    blockedChannels = Array.isArray(changes.blockedChannels.newValue)
                        ? changes.blockedChannels.newValue
                        : [];
                }
                if (changes.muteWords) {
                    muteWords = Array.isArray(changes.muteWords.newValue)
                        ? changes.muteWords.newValue
                        : [];
                }
                if (changes.blockAnonymous) {
                    blockAnonymous = Boolean(changes.blockAnonymous.newValue);
                }
                if (changes.autoFillPages) {
                    autoFillPages = Boolean(changes.autoFillPages.newValue);
                    if (!autoFillPages) {
                        removeAllFilledItems();
                    }
                }
                processVideos();
            }
        });
    }

    init();
})();

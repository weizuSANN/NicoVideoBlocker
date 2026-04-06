(function () {
    'use strict';

    let blockedChannels = [];
    let muteWords = [];
    let blockAnonymous = true;
    const DEBUG = true;

    function log(...args) {
        if (DEBUG) console.log('[NicoBlocker]', ...args);
    }

    // 動画カード(コンテナ)を特定するためのセレクタ
    const CONTAINER_SELECTORS = [
        '.VideoList-item',
        '.NC-VideoCard',
        '.RankingMainVideo',
        '.SeriesVideoList-item',
        '.SearchResult-item',
        'li[data-video-id]',
        '.mk-video-card-container',
        '.Card',
        '.VideoIntroduction-item',
        '.GridCell',
        '.video-item',
        '.VideoItem',
        '.item',
        '.TimelineItem',
        '[data-video-id]', // 汎用
        '.nico-ad' // 広告 (除外したいがコンテナとしては認識させる)
    ];

    function loadSettings() {
        chrome.storage.local.get(['blockedChannels', 'muteWords', 'blockAnonymous'], (result) => {
            blockedChannels = result.blockedChannels || [];
            muteWords = result.muteWords || [];
            if (result.blockAnonymous !== undefined) {
                blockAnonymous = result.blockAnonymous;
            }
            log('設定読み込み:', { blockedChannels, muteWords, blockAnonymous });
            processVideos();
        });
    }

    function blockChannel(id, name) {
        if (!id) return;
        const targetName = name || id;
        if (confirm(`【NicoVideoBlocker】\n\nチャンネル/ユーザー: "${targetName}"\nID: ${id}\n\nこのチャンネルをブロックしますか？`)) {
            chrome.storage.local.get(['blockedChannels'], (result) => {
                const list = result.blockedChannels || [];
                if (!list.includes(id)) {
                    list.push(id);
                    chrome.storage.local.set({ blockedChannels: list }, () => {
                        blockedChannels = list;
                        log('ブロック追加:', id);
                        processVideos();
                    });
                }
            });
        }
    }

    // 要素から動画コンテナ(カード)を探し出す
    function findContainer(element) {
        // 1. 既知のセレクタにマッチする親を探す
        for (const sel of CONTAINER_SELECTORS) {
            const c = element.closest(sel);
            if (c) return c;
        }

        // 2. 親を辿ってヒューリスティック判定
        let current = element.parentElement;
        let depth = 0;
        while (current && depth < 8) {
            // リストアイテム
            if (current.tagName === 'LI') return current;

            // クラス名判定
            if (current.className && typeof current.className === 'string') {
                if (current.className.match(/(Video|Card|Item|Renderer|GridCell)/i)) return current;
                if (current.className.match(/^(NC-|mk-|s-)/)) return current;
            }

            // 兄弟要素判定 (同じタグ・クラスの兄弟がいればリストの一部とみなす)
            if (current.parentElement && ['DIV', 'UL', 'OL'].includes(current.parentElement.tagName)) {
                const siblings = Array.from(current.parentElement.children).filter(child =>
                    child !== current &&
                    child.tagName === current.tagName &&
                    child.className === current.className &&
                    child.style.display !== 'none'
                );
                if (siblings.length > 0) return current;
            }

            current = current.parentElement;
            depth++;
        }
        return null;
    }

    // コンテナ内のユーザー情報を取得
    function getChannelInfo(container) {
        try {
            const links = container.querySelectorAll('a[href*="/user/"], a[href*="/ch/"]');
            for (const link of links) {
                const href = link.getAttribute('href');
                if (!href) continue;

                // ID抽出
                const match = href.match(/\/(user|ch)\/([^\/?]+)/);
                let id = null;
                if (match) {
                    id = match[1] + '/' + match[2];
                } else if (href.includes('ch.nicovideo.jp/')) {
                    const subMatch = href.match(/ch\.nicovideo\.jp\/([^\/?]+)/);
                    if (subMatch) id = 'ch/' + subMatch[1];
                }

                if (id) {
                    let name = link.textContent.trim();
                    if (!name) {
                        const img = link.querySelector('img');
                        if (img && img.alt) name = img.alt;
                    }
                    if (!name) name = id;

                    // メニューやタブなどの無関係なリンクを除外
                    const normalizedName = name.replace(/\s+/g, '');
                    if (/^(動画|生放送|イラスト|マンガ|記事|すべて|動画投稿|コンテンツ投稿|生放送予約・開始|生放送予約開始|マイリスト|フォロー|フォロワー|ニコニ広告|ギフト|表示切替)$/.test(normalizedName)) {
                        continue; // このリンクはスキップして次のリンクを探す
                    }

                    return { id, name, element: link };
                }
            }
        } catch (e) {
            // DOM Access error suppression
        }
        return null;
    }

    // 動画タイトルを取得 (精度向上版)
    function getVideoTitle(container) {
        // 1. link[title] は情報の宝庫
        const watchLink = container.querySelector('a[href*="/watch/"]');
        if (watchLink) {
            if (watchLink.title) return watchLink.title.trim();
            const img = watchLink.querySelector('img');
            if (img && img.alt) return img.alt.trim();
            const text = watchLink.textContent.trim();
            if (text.length > 0) return text;
        }
        // 2. クラス名で探す
        const titleEl = container.querySelector('.VideoItem-title, .NC-VideoCard-title, .VideoList-title, .RankingMainVideo-title, [class*="title"]');
        if (titleEl && titleEl.textContent) return titleEl.textContent.trim();
        return '';
    }

    // ボタン注入
    function injectButton(info) {
        if (!info || !info.element) return;
        // 親要素が非表示なら注入しない
        if (info.element.offsetParent === null) return;
        // 処理済みチェック
        if (info.element.dataset.nicoBlockProcessed) return;

        const btn = document.createElement('span');
        btn.innerHTML = '🚫';
        btn.title = `ブロック: ${info.name}`;
        Object.assign(btn.style, {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            marginLeft: '4px', cursor: 'pointer',
            background: 'rgba(0,0,0,0.05)', border: '1px solid rgba(0,0,0,0.1)',
            color: '#666', fontSize: '12px', width: '20px', height: '20px',
            borderRadius: '50%', lineHeight: '1', zIndex: '10000', userSelect: 'none'
        });

        btn.onmouseenter = () => { btn.style.background = 'rgba(255,0,0,0.1)'; btn.style.color = 'red'; btn.style.borderColor = 'red'; };
        btn.onmouseleave = () => { btn.style.background = 'rgba(0,0,0,0.05)'; btn.style.color = '#666'; btn.style.borderColor = 'rgba(0,0,0,0.1)'; };
        btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); blockChannel(info.id, info.name); };

        try {
            if (info.element.nextSibling) info.element.parentNode.insertBefore(btn, info.element.nextSibling);
            else info.element.parentNode.appendChild(btn);
            info.element.dataset.nicoBlockProcessed = 'true';
        } catch (e) { }
    }

    // メイン処理 (統合版)
    function processVideos() {
        // 設定がまだロードされていない、または変数が未定義の場合のガード
        if (!Array.isArray(muteWords)) muteWords = [];

        const host = window.location.hostname;
        const path = window.location.pathname;
        const isContextualPage = host === 'ch.nicovideo.jp' || 
                                 path.startsWith('/user/') || 
                                 path.startsWith('/mylist/') || 
                                 path.startsWith('/series/');

        const processedContainers = new Set();

        // 1. 動画リンクを起点にコンテナを探す (最も確実)
        const videoLinks = document.querySelectorAll('a[href*="/watch/"], a[href*="/shorts/"]');
        videoLinks.forEach(vlink => {
            const container = findContainer(vlink);
            if (container && !processedContainers.has(container)) {
                processedContainers.add(container);
            }
        });

        // 2. Userリンクを起点にコンテナを探す (動画リンクがないリスト用)
        const userLinks = document.querySelectorAll('a[href*="/user/"], a[href*="/ch/"]');
        userLinks.forEach(ulink => {
            const container = findContainer(ulink);
            if (container && !processedContainers.has(container)) {
                processedContainers.add(container);
            }
        });

        // 3. コンテナごとに判定
        processedContainers.forEach(container => {
            // 安全装置: リンクが多すぎる(5個以上)場合はリスト全体とみなしてスキップ
            const allLinks = container.querySelectorAll('a').length;
            // リスト判定: ユーザーリンク数で判定
            const uLinks = container.querySelectorAll('a[href*="/user/"], a[href*="/ch/"]');
            if (uLinks.length >= 5) {
                return; // Skip list container
            }

            const info = getChannelInfo(container);
            let shouldBlock = false;
            let reason = '';

            // 3.1 ミュートワード判定 (最優先)
            const videoTitle = getVideoTitle(container);
            if (videoTitle && Array.isArray(muteWords) && muteWords.length > 0) {
                const lowerTitle = videoTitle.toLowerCase();
                const triggeredWord = muteWords.find(word => word && lowerTitle.includes(word.toLowerCase()));
                if (triggeredWord) {
                    shouldBlock = true;
                    reason = `Mute Word: ${triggeredWord}`;
                    if (DEBUG) log(`Mute Hit! Title: "${videoTitle}" / Word: "${triggeredWord}"`);
                }
            }

            // 3.2 チャンネルブロック判定
            if (!shouldBlock) {
                if (info) {
                    // 名前付きユーザー
                    if (blockedChannels.includes(info.id) || blockedChannels.includes(info.name)) {
                        shouldBlock = true;
                        reason = `Blocked: ${info.name}`;
                    } else if (blockAnonymous && (info.name === 'ゲスト' || info.name.toLowerCase() === 'guest' || info.name.trim() === '')) {
                        shouldBlock = true;
                        reason = `Guest Name`;
                    }

                    // ブロック対象外ならボタン注入
                    if (!shouldBlock) {
                        injectButton(info);
                    }
                } else {
                    // ユーザー情報なし (匿名) -> 動画リンクが確実にあればブロック
                    // 広告などの誤爆を防ぐため、watchリンクがあるか再確認
                    // ただし、チャンネルページやユーザーページなどでは投稿者情報が省略されるためブロックしない
                    if (blockAnonymous && !isContextualPage && container.querySelector('a[href*="/watch/"]')) {
                        shouldBlock = true;
                        reason = 'Anonymous (No User Link)';
                    }
                }
            }

            // 表示切り替え
            if (shouldBlock) {
                if (container.style.display !== 'none') {
                    container.style.display = 'none';
                    log(`Hide [${reason}]`, container);
                }
            } else {
                if (container.style.display === 'none') {
                    container.style.display = '';
                }
            }
        });
    }

    const observer = new MutationObserver(() => processVideos());

    if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
        loadSettings();
    } else {
        document.addEventListener('DOMContentLoaded', () => {
            observer.observe(document.body, { childList: true, subtree: true });
            loadSettings();
        });
    }

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local') {
            if (changes.blockedChannels) blockedChannels = changes.blockedChannels.newValue || [];
            if (changes.blockAnonymous) blockAnonymous = changes.blockAnonymous.newValue;
            processVideos();
        }
    });
})();

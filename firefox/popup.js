document.addEventListener('DOMContentLoaded', () => {
    const isFirefoxApi = typeof browser !== 'undefined' && Boolean(browser.storage);
    const storageApi = isFirefoxApi ? browser.storage : (typeof chrome !== 'undefined' ? chrome.storage : null);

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

    const channelInput = document.getElementById('channelInput');
    const addChannelBtn = document.getElementById('addChannelBtn');
    const channelList = document.getElementById('channelList');

    const wordInput = document.getElementById('wordInput');
    const addWordBtn = document.getElementById('addWordBtn');
    const wordList = document.getElementById('wordList');

    const blockAnonymousCheckbox = document.getElementById('blockAnonymous');
    const autoFillPagesCheckbox = document.getElementById('autoFillPages');

    function loadSettings() {
        storageGet(['blockedChannels', 'muteWords', 'blockAnonymous', 'autoFillPages']).then((result) => {
            const channels = Array.isArray(result.blockedChannels) ? result.blockedChannels : [];
            const words = Array.isArray(result.muteWords) ? result.muteWords : [];
            const blockAnon = result.blockAnonymous !== undefined ? Boolean(result.blockAnonymous) : false;
            const autoFill = result.autoFillPages !== undefined ? Boolean(result.autoFillPages) : true;

            blockAnonymousCheckbox.checked = blockAnon;
            autoFillPagesCheckbox.checked = autoFill;
            renderList(channelList, channels, removeChannel);
            renderList(wordList, words, removeWord);
        });
    }

    function renderList(listEl, items, removeFn) {
        while (listEl.firstChild) {
            listEl.removeChild(listEl.firstChild);
        }

        if (items.length === 0) {
            const emptyLi = document.createElement('li');
            emptyLi.className = 'empty-msg';
            emptyLi.textContent = 'None';
            listEl.appendChild(emptyLi);
            return;
        }

        items.forEach((item) => {
            const li = document.createElement('li');
            const labelSpan = document.createElement('span');
            labelSpan.textContent = item;

            const removeBtn = document.createElement('button');
            removeBtn.textContent = 'X';
            removeBtn.type = 'button';
            removeBtn.addEventListener('click', () => removeFn(item));

            li.appendChild(labelSpan);
            li.appendChild(removeBtn);
            listEl.appendChild(li);
        });
    }

    // --- Channels ---
    function addChannel() {
        const channel = channelInput.value.trim();
        if (!channel) return;
        storageGet(['blockedChannels']).then((result) => {
            const channels = Array.isArray(result.blockedChannels) ? result.blockedChannels : [];
            if (!channels.includes(channel)) {
                channels.push(channel);
                storageSet({ blockedChannels: channels }).then(() => {
                    loadSettings();
                    channelInput.value = '';
                });
            } else {
                channelInput.value = '';
            }
        });
    }

    addChannelBtn.addEventListener('click', addChannel);
    channelInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            addChannel();
        }
    });

    function removeChannel(val) {
        storageGet(['blockedChannels']).then((result) => {
            const channels = Array.isArray(result.blockedChannels) ? result.blockedChannels : [];
            storageSet({ blockedChannels: channels.filter((c) => c !== val) }).then(loadSettings);
        });
    }

    // --- Words ---
    function addWord() {
        const word = wordInput.value.trim();
        if (!word) return;
        storageGet(['muteWords']).then((result) => {
            const words = Array.isArray(result.muteWords) ? result.muteWords : [];
            if (!words.includes(word)) {
                words.push(word);
                storageSet({ muteWords: words }).then(() => {
                    loadSettings();
                    wordInput.value = '';
                });
            } else {
                wordInput.value = '';
            }
        });
    }

    addWordBtn.addEventListener('click', addWord);
    wordInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            addWord();
        }
    });

    function removeWord(val) {
        storageGet(['muteWords']).then((result) => {
            const words = Array.isArray(result.muteWords) ? result.muteWords : [];
            storageSet({ muteWords: words.filter((w) => w !== val) }).then(loadSettings);
        });
    }

    // Toggle settings
    blockAnonymousCheckbox.addEventListener('change', (e) => {
        storageSet({ blockAnonymous: e.target.checked });
    });

    autoFillPagesCheckbox.addEventListener('change', (e) => {
        storageSet({ autoFillPages: e.target.checked });
    });

    loadSettings();
});

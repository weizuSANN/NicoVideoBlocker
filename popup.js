document.addEventListener('DOMContentLoaded', () => {
    const channelInput = document.getElementById('channelInput');
    const addChannelBtn = document.getElementById('addChannelBtn');
    const channelList = document.getElementById('channelList');

    const wordInput = document.getElementById('wordInput');
    const addWordBtn = document.getElementById('addWordBtn');
    const wordList = document.getElementById('wordList');

    const blockAnonymousCheckbox = document.getElementById('blockAnonymous');

    // Load everything
    function loadSettings() {
        chrome.storage.local.get(['blockedChannels', 'muteWords', 'blockAnonymous'], (result) => {
            const channels = result.blockedChannels || [];
            const words = result.muteWords || [];
            const blockAnon = result.blockAnonymous !== undefined ? result.blockAnonymous : true;

            blockAnonymousCheckbox.checked = blockAnon;
            renderList(channelList, channels, removeChannel);
            renderList(wordList, words, removeWord);
        });
    }

    // Generic Render List
    function renderList(listEl, items, removeFn) {
        listEl.innerHTML = '';
        if (items.length === 0) {
            listEl.innerHTML = '<li class="empty-msg">None</li>';
            return;
        }
        items.forEach((item) => {
            const li = document.createElement('li');
            li.textContent = item;
            const removeBtn = document.createElement('button');
            removeBtn.textContent = 'X';
            removeBtn.onclick = () => removeFn(item);
            li.appendChild(removeBtn);
            listEl.appendChild(li);
        });
    }

    // --- Channels ---
    addChannelBtn.onclick = () => {
        const channel = channelInput.value.trim();
        if (channel) {
            chrome.storage.local.get(['blockedChannels'], (result) => {
                const channels = result.blockedChannels || [];
                if (!channels.includes(channel)) {
                    channels.push(channel);
                    chrome.storage.local.set({ blockedChannels: channels }, () => {
                        loadSettings();
                        channelInput.value = '';
                    });
                }
            });
        }
    };

    function removeChannel(val) {
        chrome.storage.local.get(['blockedChannels'], (result) => {
            chrome.storage.local.set({ blockedChannels: (result.blockedChannels || []).filter(c => c !== val) }, loadSettings);
        });
    }

    // --- Words ---
    addWordBtn.onclick = () => {
        const word = wordInput.value.trim();
        if (word) {
            chrome.storage.local.get(['muteWords'], (result) => {
                const words = result.muteWords || [];
                if (!words.includes(word)) {
                    words.push(word);
                    chrome.storage.local.set({ muteWords: words }, () => {
                        loadSettings();
                        wordInput.value = '';
                    });
                }
            });
        }
    };

    function removeWord(val) {
        chrome.storage.local.get(['muteWords'], (result) => {
            chrome.storage.local.set({ muteWords: (result.muteWords || []).filter(w => w !== val) }, loadSettings);
        });
    }

    // Toggle Anonymous setting
    blockAnonymousCheckbox.onchange = (e) => {
        const isChecked = e.target.checked;
        chrome.storage.local.set({ blockAnonymous: isChecked });
    };

    loadSettings();
});

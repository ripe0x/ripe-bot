// Ripe Bot Preview UI

const API_BASE = window.location.origin;

// DOM Elements - Single Preview Tab
const projectSelect = document.getElementById('project');
const eventTypeSelect = document.getElementById('eventType');
const tokenIdInput = document.getElementById('tokenId');
const previewBtn = document.getElementById('preview-btn');
const tweetContent = document.getElementById('tweet-content');
const tweetImages = document.getElementById('tweet-images');
const tweetMeta = document.getElementById('tweet-meta');
const projectsGrid = document.getElementById('projects-grid');

// DOM Elements - All Events Tab
const projectSelectAll = document.getElementById('project-all');
const tokenIdInputAll = document.getElementById('tokenId-all');
const loadAllBtn = document.getElementById('load-all-btn');
const eventsList = document.getElementById('events-list');

// DOM Elements - Tabs
const tabs = document.querySelectorAll('.tab');
const tabContents = document.querySelectorAll('.tab-content');

// Event Types
const EVENT_TYPES = [
  { id: 'mint', label: 'Mint' },
  { id: 'batch_mint', label: 'Batch Mint' },
  { id: 'auction_created', label: 'Auction Created' },
  { id: 'auction_bid', label: 'Auction Bid' },
  { id: 'sale', label: 'Sale' },
  { id: 'batch_sale', label: 'Batch Sale' },
  { id: 'edition_created', label: 'Edition Created' },
  { id: 'edition_mint', label: 'Edition Mint' },
];

// State
let projects = [];

// Initialize
async function init() {
  await loadProjects();
  setupEventListeners();
  setupTabs();
}

// Load projects from API
async function loadProjects() {
  try {
    const response = await fetch(`${API_BASE}/api/projects`);
    const data = await response.json();
    projects = data.projects;

    populateProjectSelect();
    renderProjectCards();
  } catch (error) {
    console.error('Failed to load projects:', error);
    projectSelect.innerHTML = '<option value="">Failed to load</option>';
  }
}

// Populate project dropdowns
function populateProjectSelect() {
  const options = projects.map(p =>
    `<option value="${p.id}">${p.name}</option>`
  ).join('');
  projectSelect.innerHTML = options;
  projectSelectAll.innerHTML = options;
}

// Render project cards
function renderProjectCards() {
  projectsGrid.innerHTML = projects.map(project => `
    <div class="project-card">
      <h3>${project.name}</h3>
      <div class="project-id">${project.id}</div>
      <div class="chains">
        ${project.chains.map(c => `<span class="chain-tag">${c.name}</span>`).join('')}
      </div>
      <div class="events">
        <span class="event-tag ${project.events.trackMints ? 'active' : 'inactive'}">Mints</span>
        <span class="event-tag ${project.events.trackAuctionBids ? 'active' : 'inactive'}">Auctions</span>
        <span class="event-tag ${project.events.trackSales ? 'active' : 'inactive'}">Sales</span>
      </div>
    </div>
  `).join('');
}

// Setup event listeners
function setupEventListeners() {
  previewBtn.addEventListener('click', generatePreview);
  loadAllBtn.addEventListener('click', loadAllEvents);

  // Enter key to generate preview
  tokenIdInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      generatePreview();
    }
  });

  tokenIdInputAll.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
      loadAllEvents();
    }
  });
}

// Setup tab switching
function setupTabs() {
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const tabId = tab.dataset.tab;

      // Update active tab
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');

      // Update active content
      tabContents.forEach(content => {
        content.classList.remove('active');
        if (content.id === `tab-${tabId}`) {
          content.classList.add('active');
        }
      });
    });
  });
}

// Generate tweet preview
async function generatePreview() {
  const projectId = projectSelect.value;
  const eventType = eventTypeSelect.value;
  const tokenId = tokenIdInput.value;

  if (!projectId || !tokenId) {
    showError('Please select a project and enter a token ID');
    return;
  }

  previewBtn.disabled = true;
  previewBtn.textContent = 'Loading...';

  try {
    const response = await fetch(`${API_BASE}/api/preview/${projectId}/${eventType}/${tokenId}`);
    const data = await response.json();

    if (response.ok) {
      renderPreview(data);
    } else {
      showError(data.error || 'Failed to generate preview');
    }
  } catch (error) {
    console.error('Preview error:', error);
    showError('Failed to connect to API');
  } finally {
    previewBtn.disabled = false;
    previewBtn.textContent = 'Generate Preview';
  }
}

// Render tweet preview
function renderPreview(data) {
  // Format tweet text with links
  const formattedText = formatTweetText(data.text);
  tweetContent.innerHTML = formattedText;

  // Determine which images to show
  const urls = data.imageUrls || (data.imageUrl ? [data.imageUrl] : []);

  if (urls.length > 0) {
    tweetImages.style.display = 'flex';
    tweetImages.innerHTML = '';

    // Add class for grid layout based on image count
    tweetImages.className = 'tweet-images';
    if (urls.length > 1) {
      tweetImages.classList.add('multi');
    }

    urls.forEach((url, i) => {
      const img = document.createElement('img');
      img.alt = `Token preview ${i + 1}`;
      img.src = url;
      tweetImages.appendChild(img);
    });
  } else {
    tweetImages.style.display = 'none';
    tweetImages.innerHTML = '';
  }

  // Update character count
  const charCount = data.validation.length;
  const remaining = data.validation.remaining;
  const charCountEl = tweetMeta.querySelector('.char-count');

  charCountEl.textContent = `${charCount}/280`;
  charCountEl.className = 'char-count';

  if (remaining < 0) {
    charCountEl.classList.add('error');
  } else if (remaining < 20) {
    charCountEl.classList.add('warning');
  }
}

// Format tweet text (convert URLs to links)
function formatTweetText(text) {
  // Escape HTML
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Convert URLs to links
  const withLinks = escaped.replace(
    /(https?:\/\/[^\s]+)/g,
    '<a href="$1" target="_blank" rel="noopener">$1</a>'
  );

  return withLinks;
}

// Show error message
function showError(message) {
  tweetContent.innerHTML = `<div class="error-message">${message}</div>`;
  tweetImages.style.display = 'none';
  tweetImages.innerHTML = '';
}

// Load all events for a project
async function loadAllEvents() {
  const projectId = projectSelectAll.value;
  const tokenId = tokenIdInputAll.value;

  if (!projectId || !tokenId) {
    eventsList.innerHTML = '<p class="events-placeholder">Please select a project and enter a token ID</p>';
    return;
  }

  loadAllBtn.disabled = true;
  loadAllBtn.textContent = 'Loading...';
  eventsList.innerHTML = '<p class="events-placeholder">Loading all events...</p>';

  try {
    // Fetch all event types in parallel
    const results = await Promise.all(
      EVENT_TYPES.map(async (eventType) => {
        try {
          const response = await fetch(`${API_BASE}/api/preview/${projectId}/${eventType.id}/${tokenId}`);
          if (response.ok) {
            const data = await response.json();
            return { ...eventType, data, error: null };
          } else {
            const errorData = await response.json();
            return { ...eventType, data: null, error: errorData.error };
          }
        } catch (error) {
          return { ...eventType, data: null, error: error.message };
        }
      })
    );

    renderAllEvents(results);
  } catch (error) {
    eventsList.innerHTML = `<p class="events-placeholder error">Failed to load events: ${error.message}</p>`;
  } finally {
    loadAllBtn.disabled = false;
    loadAllBtn.textContent = 'Load All Events';
  }
}

// Render all events list
function renderAllEvents(results) {
  eventsList.innerHTML = results.map(result => {
    if (result.error) {
      return `
        <div class="event-row error">
          <div class="event-type-label">${result.label}</div>
          <div class="event-error">Error: ${result.error}</div>
        </div>
      `;
    }

    const { data } = result;
    const formattedText = formatTweetText(data.text);
    const urls = data.imageUrls || (data.imageUrl ? [data.imageUrl] : []);
    const charClass = data.validation.remaining < 0 ? 'error' : (data.validation.remaining < 20 ? 'warning' : '');

    return `
      <div class="event-row">
        <div class="event-type-label">${result.label}</div>
        <div class="event-preview">
          <div class="event-tweet">
            <div class="event-tweet-text">${formattedText}</div>
            <div class="event-char-count ${charClass}">${data.validation.length}/280</div>
          </div>
          ${urls.length > 0 ? `
            <div class="event-images ${urls.length > 1 ? 'multi' : ''}">
              ${urls.map((url, i) => `<img src="${url}" alt="Preview ${i + 1}" loading="lazy">`).join('')}
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');
}

// Initialize on load
document.addEventListener('DOMContentLoaded', init);

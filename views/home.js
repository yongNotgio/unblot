// views/home.js
// Home view matching the Unblot UI design — hero, sidebar, enhanced cards
import {
  fetchPoemsPaginated,
  fetchPoemCardMetadata,
  savePoem,
  unsavePoem,
  fetchCollections,
  createCollection,
} from '../poems.js';
import { likePoem, unlikePoem } from '../likes.js';
import { fetchComments, addComment, deleteComment, updateComment, renderCommentItem } from '../comments.js';
import { currentUser } from '../auth.js';
import { supabase } from '../utils/supabase.js';
import { utils } from '../utils.js';
import { poemPath } from '../shared/site.js';

// Cache hero stats + daily prompt for 5 minutes (memory + sessionStorage)
// so revisiting or refreshing /feed costs 0 extra Supabase queries
let _heroMetaCache = null;
const HERO_META_TTL_MS = 5 * 60 * 1000;
const HERO_META_STORAGE_KEY = 'unblot_hero_meta_v2';

// Color palette for avatars
const AVATAR_COLORS = ['#8b5cf6','#ec4899','#f59e0b','#22c55e','#3b82f6','#ef4444','#14b8a6','#f97316'];
function getAvatarColor(str) {
  let hash = 0;
  for (let i = 0; i < (str || '').length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

// Daily prompts — fallback only (DB prompts take priority)
const DAILY_PROMPTS = [
  { title: "Silence in Chaos", desc: "Write a creative about finding peace in a busy city" },
  { title: "Letters Never Sent", desc: "Compose words you always wanted to say but never did" },
  { title: "The Color of Longing", desc: "Describe a feeling using colors as your only metaphor" },
  { title: "Echoes of Tomorrow", desc: "Write about a future you can only imagine" },
  { title: "Between the Lines", desc: "A poem about what's left unsaid in conversation" },
  { title: "Whispers at Dawn", desc: "Capture the quiet moments before the world wakes" },
  { title: "Unspoken Truths", desc: "Express what hides behind everyday pleasantries" },
  { title: "When Stars Collide", desc: "Write about two worlds meeting for the first time" },
  { title: "The Weight of Words", desc: "Explore how language can heal or hurt" },
  { title: "Dancing with Shadows", desc: "A poem about confronting your inner darkness" }
];

function getFallbackPrompt() {
  const day = Math.floor(Date.now() / 86400000);
  return DAILY_PROMPTS[day % DAILY_PROMPTS.length];
}

async function getDailyPromptFromDB() {
  try {
    // Get today's date in Philippine time (Asia/Manila, UTC+8)
    const today = new Date().toLocaleString('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).split(',')[0];
    const { data, error } = await supabase
      .from('prompts')
      .select('*')
      .eq('active_date', today)
      .eq('is_active', true)
      .single();
    if (error || !data) return null;
    return { title: data.title, desc: data.description || 'Write a poem inspired by this prompt' };
  } catch {
    return null;
  }
}

async function fetchAllPoemViewsAndAuthors() {
  let totalViews = 0;
  const authors = new Set();
  const PAGE_SIZE = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await Promise.resolve(
      supabase
        .from('poems')
        .select('views_count,user_id')
        .order('id', { ascending: true })
        .range(offset, offset + PAGE_SIZE - 1)
    ).catch(() => ({ data: [], error: true }));

    if (error || !Array.isArray(data) || data.length === 0) break;
    for (const row of data) {
      totalViews += Number(row.views_count) || 0;
      if (row.user_id) authors.add(row.user_id);
    }
    offset += data.length;
    if (data.length < PAGE_SIZE) break;
  }

  return { totalViews, uniqueAuthors: authors.size };
}

async function getHeroMetadata() {
  if (_heroMetaCache && (Date.now() - _heroMetaCache.fetchedAt) < HERO_META_TTL_MS) {
    return _heroMetaCache.data;
  }

  try {
    const raw = sessionStorage.getItem(HERO_META_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.data && (Date.now() - parsed.fetchedAt) < HERO_META_TTL_MS) {
        _heroMetaCache = parsed;
        return parsed.data;
      }
    }
  } catch (e) {}

  const [likesRes, commentsRes, usersRes, poemAgg, dbPrompt] = await Promise.all([
    Promise.resolve(supabase.from('likes').select('*', { count: 'exact', head: true })).catch(() => ({ count: 0 })),
    Promise.resolve(supabase.from('comments').select('*', { count: 'exact', head: true })).catch(() => ({ count: 0 })),
    Promise.resolve(supabase.rpc('get_all_users', {}, { count: 'exact', head: true })).catch(() => ({ count: 0 })),
    fetchAllPoemViewsAndAuthors(),
    getDailyPromptFromDB(),
  ]);

  const totalLikes = !likesRes?.error && typeof likesRes?.count === 'number' ? likesRes.count : 0;
  const totalComments = !commentsRes?.error && typeof commentsRes?.count === 'number' ? commentsRes.count : 0;
  const registeredUsers = !usersRes?.error && typeof usersRes?.count === 'number' ? usersRes.count : 0;
  const totalUsers = registeredUsers || poemAgg.uniqueAuthors;
  const totalViews = poemAgg.totalViews;
  const prompt = dbPrompt || getFallbackPrompt();

  const data = { totalUsers, totalLikes, totalComments, totalViews, prompt };
  _heroMetaCache = { fetchedAt: Date.now(), data };
  try {
    sessionStorage.setItem(HERO_META_STORAGE_KEY, JSON.stringify(_heroMetaCache));
  } catch (e) {}
  return data;
}

export async function renderHome(dom, page = 1) {
  const BATCH_SIZE = 10;

  dom.app.innerHTML = `<div class="text-center text-lg" style="padding: 3rem 0;">Loading poems...</div>`;
  utils.showLoading(dom, true);

  try {
    // Fetch first batch + cached hero metadata in parallel
    const [result, heroMeta] = await Promise.all([
      fetchPoemsPaginated({ page: 1, limit: BATCH_SIZE }),
      getHeroMetadata(),
    ]);
    const { data: poems, total: totalCount, hasNextPage } = result;
    const { totalUsers, totalLikes, totalComments, totalViews, prompt } = heroMeta;

    // Track infinite-scroll state
    let currentPage = 1;
    let allLoadedPoems = [...poems];
    let isLoadingMore = false;
    let hasMore = hasNextPage;

    const totalPoems = totalCount || poems.length;

    const statsParts = [
      totalUsers > 0 ? `${totalUsers.toLocaleString()} Poets` : null,
      `${totalPoems.toLocaleString()} Works`,
      `${totalLikes.toLocaleString()} Likes`,
      `${totalComments.toLocaleString()} Comments`,
      `${totalViews.toLocaleString()} Views`,
    ].filter(Boolean);

    // === BUILD HERO ===
    let heroHtml = '';
    heroHtml = `
      <section class="hero-section animate-fade-in">
        <div class="stats-line">${statsParts.join(' &bull; ')}</div>
        <h1 class="hero-title">Ready to inspire today?</h1>
        <div class="hero-actions">
          <a class="hero-btn-primary" href="/${currentUser ? 'add-poem' : 'register'}">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
            New Poem
          </a>
          <a class="hero-btn-secondary" href="/discover">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
            Collection Feed
          </a>
        </div>
      </section>`;

    // === DAILY PROMPT WIDGET ===
    const dailyPromptHtml = `
    <div class="sidebar-widget animate-fade-in stagger-2">
      <div class="widget-title">
        <div style="display: flex; align-items: center; gap: 0.5rem;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z" stroke="currentColor" stroke-width="2"/><path d="M8 14s1.5 2 4 2 4-2 4-2" stroke="currentColor" stroke-width="2"/></svg>
          Daily Prompt
        </div>
        <div class="prompt-timer" id="prompt-timer">
          <svg width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          <span id="prompt-countdown">Loading...</span>
        </div>
      </div>
      <div class="prompt-visual">
        <div class="prompt-circle" style="background: linear-gradient(135deg, #f97316, #ec4899);"></div>
      </div>
      <div class="daily-prompt-text">"${prompt.title}"</div>
      <div class="prompt-description">${prompt.desc}</div>
      <button class="daily-prompt-btn" onclick="window.location.assign('/add-poem?prompt_title=${encodeURIComponent(prompt.title)}')">Accept Challenge</button>
    </div>`;

    // === POEM CARD BUILDER ===
    function buildPoemCardHtml(poem, index) {
      const content = utils.escapeHTML(poem.content);
      const preview = content.length > 200 ? content.slice(0, 200) + '...' : content;
      const tags = utils.tagsToString(poem.tags).split(', ').filter(t => t && t !== 'None');
      const isLatest = index < 3;
      const timeAgo = utils.formatDate(poem.created_at);
      const avatarColor = getAvatarColor(poem.user_id);
      const poetNumber = poem.user_id ? poem.user_id.substring(poem.user_id.length - 4).toUpperCase() : '0000';
      const category = tags.length > 0 ? tags[0] : '';

      return `
      <article class="poem-card-enhanced animate-fade-in stagger-${(index % 4) + 1}" data-poem-id="${poem.id}">
        <div class="poem-card-header">
          <div class="card-avatar" style="background: ${avatarColor};">
            <svg width="18" height="18" fill="none" stroke="#fff" stroke-width="2" viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          </div>
          <div class="card-author-info">
            <div class="card-author-name">Anonymous Poet #${poetNumber}</div>
            <div class="card-author-date">Posted ${timeAgo}</div>
          </div>
          ${poem.prompt_date ? `<div style="margin-left: auto;">${utils.promptDayTag(poem.prompt_date, poem.prompt_title)}</div>` : ''}
        </div>
        <a class="card-poem-title" href="${poemPath(poem)}" data-poem-id="${poem.id}">${utils.escapeHTML(poem.title)}</a>
        <div class="card-poem-preview">${preview.replace(/\n/g, '<br>')}</div>
        ${poem.image ? `<div class="card-poem-image" style="aspect-ratio: ${poem.aspect_ratio ? poem.aspect_ratio.replace(':', '/') : '4/3'};"><img src="${poem.image}" alt="Poem image" loading="lazy" /></div>` : ''}
        ${isLatest ? `<div style="margin: 0.75rem 0;"><span class="card-top-pick"><svg width="10" height="10" fill="currentColor" viewBox="0 0 24 24"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg> Latest</span></div>` : ''}
        ${tags.length > 0 ? `<div class="card-tags">${tags.map(tag => `<span class="tag-pill">${tag}</span>`).join('')}</div>` : ''}
        <div class="card-actions">
          <button class="card-action-btn like-btn" data-id="${poem.id}">
            <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
            <span class="like-count" id="like-count-${poem.id}">0</span>
          </button>
          <button class="card-action-btn toggle-comments-btn" data-id="${poem.id}">
            <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
            <span class="comments-count" id="comments-count-${poem.id}">0</span>
          </button>
          <button class="card-action-btn share-btn" data-id="${poem.id}">
            <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
          </button>
          <button class="card-action-btn save-btn" data-id="${poem.id}" title="Save to collection">
            <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
          </button>
          <a class="card-action-btn card-read-more" href="${poemPath(poem)}" data-poem-id="${poem.id}">Read More</a>
        </div>
        <div class="comments-section hidden" id="comments-section-${poem.id}">
          <div style="font-weight: 600; font-size: 0.875rem; color: var(--primary); margin-bottom: 0.75rem;">Comments</div>
          <ul class="comments-list" id="comments-list-${poem.id}" style="margin-bottom: 1rem; list-style: none; padding: 0;"></ul>
          <form class="comment-form flex gap-2" data-id="${poem.id}">
            <input type="text" class="comment-input modern-input flex-1" placeholder="Add a comment..." required style="padding: 0.5rem 1rem; font-size: 0.875rem;" />
            <button type="submit" class="action-btn action-btn-primary">Post</button>
          </form>
        </div>
      </article>`;
    }

    const poemCardsHtml = poems.map((poem, index) => buildPoemCardHtml(poem, index)).join('');

    const topPoetsHtml = '';

    // === ASSEMBLE FULL LAYOUT ===
    let html = `<div class="home-container">
      ${heroHtml}
      <div class="home-layout">
        <div class="home-main">
          <div id="poems-feed" class="poems-feed">
            ${poems.length === 0 ? `
              <div class="empty-state">
                <p class="empty-title">No poems found yet.</p>
                <p class="empty-subtitle">Be the first to share your words!</p>
              </div>` : poemCardsHtml}
          </div>
          <div id="feed-loader" class="feed-loader" style="display: ${hasMore ? 'flex' : 'none'};">
            <div class="feed-spinner"></div>
            <span class="feed-loader-text">Loading more poems...</span>
          </div>
          <div id="feed-end" class="feed-end" style="display: ${!hasMore && poems.length > 0 ? 'block' : 'none'};">
            <span class="feed-end-line"></span>
            <span class="feed-end-text">You've reached the end</span>
            <span class="feed-end-line"></span>
          </div>
          <div id="feed-sentinel" style="height: 1px;"></div>
        </div>
        <aside class="home-sidebar">
          ${dailyPromptHtml}
          ${topPoetsHtml}
        </aside>
      </div>
    </div>`;

    dom.app.innerHTML = html;

    const feedEl = document.getElementById('poems-feed');
    const loaderEl = document.getElementById('feed-loader');
    const endEl = document.getElementById('feed-end');
    const sentinelEl = document.getElementById('feed-sentinel');

    async function loadMorePoems() {
      if (isLoadingMore || !hasMore) return;
      isLoadingMore = true;
      loaderEl.style.display = 'flex';

      try {
        currentPage++;
        const nextResult = await fetchPoemsPaginated({ page: currentPage, limit: BATCH_SIZE });
        const newPoems = nextResult.data;
        hasMore = nextResult.hasNextPage;

        if (newPoems.length > 0) {
          const startIndex = allLoadedPoems.length;
          allLoadedPoems.push(...newPoems);

          const fragment = document.createDocumentFragment();
          const temp = document.createElement('div');
          temp.innerHTML = newPoems.map((poem, i) => buildPoemCardHtml(poem, startIndex + i)).join('');
          while (temp.firstChild) fragment.appendChild(temp.firstChild);
          feedEl.appendChild(fragment);

          attachPoemInteractions(newPoems, dom);
        }

        if (!hasMore) {
          loaderEl.style.display = 'none';
          if (allLoadedPoems.length > 0) endEl.style.display = 'flex';
        }
      } catch (err) {
        console.error('Failed to load more poems:', err);
        hasMore = false;
        loaderEl.style.display = 'none';
      } finally {
        isLoadingMore = false;
        if (hasMore) loaderEl.style.display = 'none';
      }
    }

    // Use IntersectionObserver to trigger loading
    if (sentinelEl && hasMore) {
      const observer = new IntersectionObserver((entries) => {
        if (!document.contains(sentinelEl)) {
          observer.disconnect();
          return;
        }
        if (entries[0].isIntersecting && hasMore && !isLoadingMore) {
          loadMorePoems();
        }
      }, { rootMargin: '300px' });
      observer.observe(sentinelEl);
    }

    // === INTERACTION WIRING FUNCTION (batched: 2-3 queries per batch instead of 4 * N) ===
    let exportPoemAsImage = null;
    import('../utils/imageExport.js').then(mod => { exportPoemAsImage = mod.exportPoemAsImage; });

    async function attachPoemInteractions(poemBatch, dom) {
      if (!poemBatch || !poemBatch.length) return;

      // Prompt day tag click handlers
      dom.app.querySelectorAll('.prompt-day-tag').forEach(tag => {
        if (!tag.dataset.bound) {
          tag.dataset.bound = '1';
          tag.addEventListener('click', (e) => {
            e.stopPropagation();
            utils.showPromptDetails(dom, tag.dataset.promptDate);
          });
        }
      });

      // Image lightbox click handlers
      dom.app.querySelectorAll('.card-poem-image').forEach(el => {
        if (!el.dataset.bound) {
          el.dataset.bound = '1';
          el.addEventListener('click', () => {
            const img = el.querySelector('img');
            if (img && img.src) utils.openImageLightbox(img.src);
          });
        }
      });

      // Batch-fetch like counts, comment counts, user likes, and user saves in 2-3 total queries
      const poemIds = poemBatch.map(p => p.id);
      const { likeCounts, commentCounts, likedIds, savedIds } = await fetchPoemCardMetadata(
        poemIds,
        currentUser?.id || null
      );

      poemBatch.forEach(poem => {
        let likeCount = likeCounts[poem.id] || 0;
        let isLiked = likedIds.has(poem.id);
        let isSaved = savedIds.has(poem.id);

        const likeCountSpan = dom.app.querySelector(`#like-count-${poem.id}`);
        if (likeCountSpan) likeCountSpan.textContent = likeCount;

        const commentsCountSpan = dom.app.querySelector(`#comments-count-${poem.id}`);
        if (commentsCountSpan) commentsCountSpan.textContent = commentCounts[poem.id] || 0;

        // Like button (optimistic local state — 1 write instead of 3-4 queries)
        const likeBtn = dom.app.querySelector(`.like-btn[data-id='${poem.id}']`);
        if (likeBtn) {
          if (isLiked) likeBtn.classList.add('like-active');
          likeBtn.onclick = async () => {
            if (!currentUser) {
              utils.showModal(dom, 'Login to like poems!');
              return;
            }
            if (likeBtn.disabled) return;
            likeBtn.disabled = true;
            try {
              if (isLiked) {
                await unlikePoem(poem.id, currentUser.id);
                isLiked = false;
                likeCount = Math.max(0, likeCount - 1);
                likeBtn.classList.remove('like-active');
              } else {
                await likePoem(poem.id, currentUser.id, poem.user_id);
                isLiked = true;
                likeCount += 1;
                likeBtn.classList.add('like-active');
              }
              if (likeCountSpan) likeCountSpan.textContent = likeCount;
            } catch (err) {
              utils.showToast(dom, 'Failed to update like', 2500, 'error');
            } finally {
              likeBtn.disabled = false;
            }
          };
        }

        // Share button
        const shareBtn = dom.app.querySelector(`.share-btn[data-id='${poem.id}']`);
        if (shareBtn) {
          shareBtn.onclick = () => {
            const url = window.location.origin + poemPath(poem);
            utils.showModal(dom, 'Share this poem', [
              {
                label: 'Copy Link',
                class: 'nav-btn px-2 py-1 text-xs',
                onClick: () => {
                  navigator.clipboard.writeText(url);
                  utils.showToast(dom, 'Link copied!');
                  utils.hideModal(dom);
                }
              },
              {
                label: 'Download as Image',
                class: 'nav-btn px-2 py-1 text-xs',
                onClick: async () => {
                  utils.hideModal(dom);
                  if (exportPoemAsImage) await exportPoemAsImage(poem.id);
                }
              }
            ]);
          };
        }

        // Save/bookmark button
        const saveBtn = dom.app.querySelector(`.save-btn[data-id='${poem.id}']`);
        if (saveBtn && currentUser) {
          if (isSaved) saveBtn.classList.add('save-active');
          saveBtn.onclick = async () => {
            if (isSaved) {
              await unsavePoem(poem.id, currentUser.id);
              isSaved = false;
              saveBtn.classList.remove('save-active');
              utils.showToast(dom, 'Removed from saved');
            } else {
              const collections = await fetchCollections(currentUser.id);
              if (collections.length === 0) {
                dom.modalMessage.innerHTML = `
                  <h3 style="margin-bottom:1rem;font-size:1.1rem;color:var(--text-primary);">Create your first collection</h3>
                  <p style="margin-bottom:1rem;color:var(--text-secondary);font-size:0.9rem;">Collections help organize your saved poems.</p>
                  <input id="new-collection-name" class="modern-input" type="text" placeholder="Collection name" style="width:100%;margin-bottom:0.75rem;padding:0.5rem 1rem;font-size:0.9rem;" />
                  <input id="new-collection-desc" class="modern-input" type="text" placeholder="Description (optional)" style="width:100%;margin-bottom:1rem;padding:0.5rem 1rem;font-size:0.9rem;" />`;
                dom.modalActions.innerHTML = `
                  <button id="cancel-create-collection" class="action-btn action-btn-secondary" style="padding:0.4rem 1rem;font-size:0.85rem;">Save Unsorted</button>
                  <button id="confirm-create-collection" class="action-btn action-btn-primary" style="padding:0.4rem 1rem;font-size:0.85rem;">Create & Save</button>`;
                dom.modalBg.classList.remove('hidden');
                document.getElementById('new-collection-name')?.focus();
                document.getElementById('cancel-create-collection')?.addEventListener('click', async () => {
                  utils.hideModal(dom);
                  await savePoem(poem.id, currentUser.id, null);
                  isSaved = true;
                  saveBtn.classList.add('save-active');
                  utils.showToast(dom, 'Saved to Unsorted');
                });
                document.getElementById('confirm-create-collection')?.addEventListener('click', async () => {
                  const name = document.getElementById('new-collection-name')?.value.trim();
                  if (!name) return;
                  const desc = document.getElementById('new-collection-desc')?.value.trim() || '';
                  try {
                    const newCol = await createCollection(currentUser.id, name, desc);
                    await savePoem(poem.id, currentUser.id, newCol.id);
                    isSaved = true;
                    saveBtn.classList.add('save-active');
                    utils.hideModal(dom);
                    utils.showToast(dom, `Saved to "${name}"`);
                  } catch (err) {
                    utils.showToast(dom, 'Failed to create collection: ' + (err.message || err), 3000, 'error');
                  }
                });
              } else {
                dom.modalMessage.innerHTML = `
                  <h3 style="margin-bottom:1rem;font-size:1.1rem;color:var(--text-primary);">Save to collection</h3>
                  <select id="collection-select" class="modern-input" style="width:100%;padding:0.5rem 1rem;font-size:0.9rem;margin-bottom:1rem;">
                    <option value="">Unsorted</option>
                    ${collections.map(c => `<option value="${c.id}">${utils.escapeHTML(c.name)}</option>`).join('')}
                  </select>`;
                dom.modalActions.innerHTML = `
                  <button id="cancel-save" class="action-btn action-btn-secondary" style="padding:0.4rem 1rem;font-size:0.85rem;">Cancel</button>
                  <button id="confirm-save" class="action-btn action-btn-primary" style="padding:0.4rem 1rem;font-size:0.85rem;">Save</button>`;
                dom.modalBg.classList.remove('hidden');
                document.getElementById('collection-select')?.focus();
                document.getElementById('cancel-save')?.addEventListener('click', () => utils.hideModal(dom));
                document.getElementById('confirm-save')?.addEventListener('click', async () => {
                  const selectedId = document.getElementById('collection-select')?.value || null;
                  try {
                    await savePoem(poem.id, currentUser.id, selectedId);
                    isSaved = true;
                    saveBtn.classList.add('save-active');
                    utils.hideModal(dom);
                    const collectionName = selectedId ? collections.find(c => c.id === selectedId)?.name : 'Unsorted';
                    utils.showToast(dom, `Saved to ${collectionName}`);
                  } catch (err) {
                    utils.showToast(dom, 'Failed to save: ' + (err.message || err), 3000, 'error');
                  }
                });
              }
            }
          };
        } else if (saveBtn) {
          saveBtn.onclick = () => utils.showModal(dom, 'Login to save poems!');
        }

        // Comments logic (loaded lazily only when user opens comments)
        const commentsList = dom.app.querySelector(`#comments-list-${poem.id}`);
        const commentsSection = dom.app.querySelector(`#comments-section-${poem.id}`);
        const toggleCommentsBtn = dom.app.querySelector(`.toggle-comments-btn[data-id='${poem.id}']`);
        let commentsVisible = false;
        let comments = [];

        async function renderComments() {
          comments = await fetchComments(poem.id);
          commentsList.innerHTML = comments.length === 0
            ? '<li style="font-size: 0.75rem; color: var(--text-muted); padding: 0.5rem 0; font-style: italic;">No comments yet.</li>'
            : comments.map(c => renderCommentItem(c, poem.user_id, currentUser)).join('');

          commentsList.querySelectorAll('.edit-comment-btn').forEach(btn => {
            btn.onclick = () => {
              const cid = btn.getAttribute('data-cid');
              const orig = comments.find(c => c.id === cid);
              if (!orig) return;
              const editDiv = document.createElement('div');
              editDiv.innerHTML = `
                <input class="edit-comment-input modern-input" value="${utils.escapeHTML(orig.comment_text)}" style="font-size: 0.85rem; padding: 0.4rem 0.75rem; margin: 0.25rem 0;" />
                <div style="display: flex; gap: 0.5rem; margin-top: 0.25rem;">
                  <button class="save-edit-btn action-btn action-btn-primary" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Save</button>
                  <button class="cancel-edit-btn action-btn action-btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.75rem;">Cancel</button>
                </div>
              `;
              btn.parentElement.appendChild(editDiv);
              editDiv.querySelector('.save-edit-btn').onclick = async () => {
                const newText = editDiv.querySelector('.edit-comment-input').value.trim();
                if (newText && newText !== orig.comment_text) {
                  await updateComment(cid, newText);
                  await renderComments();
                }
              };
              editDiv.querySelector('.cancel-edit-btn').onclick = () => editDiv.remove();
            };
          });
          commentsList.querySelectorAll('.delete-comment-btn').forEach(btn => {
            btn.onclick = async () => {
              const cid = btn.getAttribute('data-cid');
              await deleteComment(cid);
              await renderComments();
            };
          });
          const countSpan = dom.app.querySelector(`#comments-count-${poem.id}`);
          if (countSpan) countSpan.textContent = comments.length;
        }

        if (toggleCommentsBtn) {
          toggleCommentsBtn.onclick = async () => {
            commentsVisible = !commentsVisible;
            commentsSection.classList.toggle('hidden', !commentsVisible);
            if (commentsVisible) await renderComments();
          };
        }

        const commentForm = dom.app.querySelector(`.comment-form[data-id='${poem.id}']`);
        if (commentForm) {
          commentForm.onsubmit = async (e) => {
            e.preventDefault();
            const input = commentForm.querySelector('.comment-input');
            const text = input.value.trim();
            if (!text) return;
            try {
              if (!currentUser || !currentUser.id) {
                utils.showModal(dom, 'Login to comment on poems!');
                return;
              }
              const addedComment = await addComment({ poem_id: poem.id, user_id: currentUser.id, comment_text: text, poem_author_id: poem.user_id });
              if (!addedComment) return;
              input.value = '';
              await renderComments();
            } catch (err) {
              utils.showModal(dom, 'Failed to add comment: ' + (err.message || err));
            }
          };
        }
      });
    }

    // === PROMPT COUNTDOWN TIMER ===
    let countdownInterval = null;
    function updatePromptCountdown() {
      const countdownEl = document.getElementById('prompt-countdown');
      if (!countdownEl) {
        if (countdownInterval) {
          clearInterval(countdownInterval);
          countdownInterval = null;
        }
        return;
      }
      
      // Get current time in Philippine timezone
      const nowPhilippine = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Manila' }));
      
      // Get midnight tonight in Philippine timezone
      const midnightPhilippine = new Date(nowPhilippine);
      midnightPhilippine.setHours(24, 0, 0, 0);
      
      const diff = midnightPhilippine - nowPhilippine;
      
      if (diff <= 0) {
        countdownEl.textContent = 'Expired';
        return;
      }
      
      const hours = Math.floor(diff / (1000 * 60 * 60));
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((diff % (1000 * 60)) / 1000);
      
      countdownEl.textContent = `${hours}h ${minutes}m ${seconds}s`;
    }
    
    // Update countdown immediately and every second
    updatePromptCountdown();
    countdownInterval = setInterval(updatePromptCountdown, 1000);

    // === DOM INTERACTION SETUP ===
    setTimeout(() => {
      // Hide header view toggles
      const headerToggleContainer = document.getElementById('header-view-toggle-container');
      if (headerToggleContainer) headerToggleContainer.classList.add('hidden');
      const mobileHeaderToggleContainer = document.getElementById('mobile-header-toggle-container');
      if (mobileHeaderToggleContainer) mobileHeaderToggleContainer.classList.add('hidden');
    }, 0);

    // Wire up first batch
    attachPoemInteractions(poems, dom);

  } catch (err) {
    dom.app.innerHTML = `<div class="text-center text-red-600" style="padding: 3rem 0;">Failed to load poems: ${err.message || err}</div>`;
  } finally {
    utils.showLoading(dom, false);
  }
}

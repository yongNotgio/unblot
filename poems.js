// poems.js
// Poem CRUD and real-time logic for Poetry Share app
import { supabase } from './utils/supabase.js';

// Card projection: omits unused large columns like original_image
const POEM_CARD_COLS = 'id,title,content,tags,user_id,views_count,image,aspect_ratio,prompt_date,prompt_title,created_at';

// Short in-memory cache for trending results (60s TTL) to avoid repeat scans
let _trendingCache = null;
const TRENDING_CACHE_TTL_MS = 60 * 1000;

/**
 * Batch-fetch card metadata (like counts, comment counts, user likes, user saves)
 * for an array of poem IDs in 2-3 total queries instead of 4 * N per-poem queries.
 */
export async function fetchPoemCardMetadata(poemIds, userId = null, {
  includeCounts = true,
  includeLikes = true,
  includeSaves = true,
} = {}) {
  const uniqueIds = [...new Set((poemIds || []).filter(Boolean))];
  const likeCounts = {};
  const commentCounts = {};
  const likedIds = new Set();
  const savedIds = new Set();

  if (!uniqueIds.length) {
    return { likeCounts, commentCounts, likedIds, savedIds };
  }

  const tasks = [];

  if (includeCounts) {
    // 1 query for BOTH like counts AND (if <1000 rows) user's liked status!
    tasks.push(
      supabase
        .from('likes')
        .select(userId && includeLikes ? 'poem_id,user_id' : 'poem_id')
        .in('poem_id', uniqueIds)
        .then(async ({ data, error }) => {
          if (error || !data) return;
          for (const row of data) {
            likeCounts[row.poem_id] = (likeCounts[row.poem_id] || 0) + 1;
            if (userId && includeLikes && row.user_id === userId) {
              likedIds.add(row.poem_id);
            }
          }
          // Safety fallback: if a batch hit PostgREST's 1,000-row cap, verify user's likes directly
          if (userId && includeLikes && data.length >= 1000) {
            const { data: uLikes } = await supabase
              .from('likes')
              .select('poem_id')
              .eq('user_id', userId)
              .in('poem_id', uniqueIds);
            (uLikes || []).forEach(r => likedIds.add(r.poem_id));
          }
        })
    );

    // 1 query for comment counts only (no comment_text downloaded!)
    tasks.push(
      supabase
        .from('comments')
        .select('poem_id')
        .in('poem_id', uniqueIds)
        .then(({ data, error }) => {
          if (error || !data) return;
          for (const row of data) {
            commentCounts[row.poem_id] = (commentCounts[row.poem_id] || 0) + 1;
          }
        })
    );
  } else if (userId && includeLikes) {
    // Only need which poems the user liked (e.g. Trending already has counts)
    tasks.push(
      supabase
        .from('likes')
        .select('poem_id')
        .eq('user_id', userId)
        .in('poem_id', uniqueIds)
        .then(({ data, error }) => {
          if (!error && data) data.forEach(r => likedIds.add(r.poem_id));
        })
    );
  }

  if (userId && includeSaves) {
    tasks.push(
      supabase
        .from('saved_poems')
        .select('poem_id')
        .eq('user_id', userId)
        .in('poem_id', uniqueIds)
        .then(({ data, error }) => {
          if (!error && data) data.forEach(r => savedIds.add(r.poem_id));
        })
    );
  }

  await Promise.all(tasks);
  return { likeCounts, commentCounts, likedIds, savedIds };
}
import { submitTurnstileWrite } from './utils/turnstile.js';

/**
 * Fetch all poems for a given user (or all, if no userId)
 */
export async function fetchPoems(userId = null) {
  let query = supabase.from('poems').select('*').order('created_at', { ascending: false });
  if (userId && typeof userId === 'string') query = query.eq('user_id', userId);
  // If userId is an object, treat as options
  if (userId && typeof userId === 'object') {
    if (userId.userId) query = query.eq('user_id', userId.userId);
    if (userId.search && userId.search.trim()) {
      // Server-side search filtering using ilike (* is the PostgREST wildcard in .or())
      const searchTerm = userId.search.trim();
      query = query.or(`title.ilike.*${searchTerm}*,content.ilike.*${searchTerm}*`);
    }
  }
  const { data, error } = await query;
  if (error) throw error;
  
  // Additional client-side tag filtering if search is provided
  if (userId && typeof userId === 'object' && userId.search && userId.search.trim()) {
    const search = userId.search.trim().toLowerCase();
    return data.filter(poem => {
      // Already matched by server-side title/content filter, or check tags
      if (poem.tags) {
        if (Array.isArray(poem.tags)) {
          return poem.tags.some(tag => tag && tag.toLowerCase().includes(search));
        } else if (typeof poem.tags === 'string') {
          return poem.tags.toLowerCase().includes(search);
        }
      }
      return true; // Keep poems that matched title/content
    });
  }
  
  return data;
}

/**
 * Fetch poems with pagination support
 */
export async function fetchPoemsPaginated(options = {}) {
  const {
    userId = null,
    search = '',
    page = 1,
    limit = 10,
    orderBy = 'created_at',
    ascending = false
  } = options;

  let query = supabase
    .from('poems')
    .select(POEM_CARD_COLS, { count: 'exact' })
    .order(orderBy, { ascending });

  if (userId) query = query.eq('user_id', userId);

  // Server-side search filtering using ilike (* is the PostgREST wildcard in .or())
  if (search && search.trim()) {
    const searchTerm = search.trim();
    query = query.or(`title.ilike.*${searchTerm}*,content.ilike.*${searchTerm}*`);
  }

  // Apply pagination
  const offset = (page - 1) * limit;
  query = query.range(offset, offset + limit - 1);

  const { data, error, count } = await query;
  if (error) throw error;

  return {
    data: data || [],
    total: count || 0,
    page,
    limit,
    totalPages: Math.ceil((count || 0) / limit),
    hasNextPage: page < Math.ceil((count || 0) / limit),
    hasPrevPage: page > 1
  };
}

/**
 * Fetch poems with smart sorting: recent poems first (last 2 days), then randomized
 */
export async function fetchPoemsWithSmartSort(userId = null, options = {}) {
  // First, fetch all poems
  let query = supabase.from('poems').select('*');
  if (userId && typeof userId === 'string') query = query.eq('user_id', userId);
  if (options.userId) query = query.eq('user_id', options.userId);
  
  // Server-side search filtering using ilike (* is the PostgREST wildcard in .or())
  if (options.search && options.search.trim()) {
    const searchTerm = options.search.trim();
    query = query.or(`title.ilike.*${searchTerm}*,content.ilike.*${searchTerm}*`);
  }
  
  const { data, error } = await query;
  if (error) throw error;
  
  // Additional client-side tag filtering if search is provided
  let filteredPoems = data;
  if (options.search && options.search.trim()) {
    const search = options.search.trim().toLowerCase();
    filteredPoems = data.filter(poem => {
      // Already matched by server-side title/content filter, or check tags
      if (poem.tags) {
        if (Array.isArray(poem.tags)) {
          return poem.tags.some(tag => tag && tag.toLowerCase().includes(search));
        } else if (typeof poem.tags === 'string') {
          return poem.tags.toLowerCase().includes(search);
        }
      }
      return true; // Keep poems that matched title/content
    });
  }
  
  // Separate recent poems (last 2 days) from older ones
  const now = new Date();
  const twoDaysAgo = new Date(now.getTime() - (2 * 24 * 60 * 60 * 1000));
  
  const recentPoems = [];
  const olderPoems = [];
  
  filteredPoems.forEach(poem => {
    const poemDate = new Date(poem.created_at);
    if (poemDate >= twoDaysAgo) {
      recentPoems.push(poem);
    } else {
      olderPoems.push(poem);
    }
  });
  
  // Sort recent poems by creation date (newest first)
  recentPoems.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  
  // Shuffle older poems randomly
  const shuffledOlderPoems = [...olderPoems].sort(() => Math.random() - 0.5);
  
  // Combine: recent poems first, then randomized older poems
  return [...recentPoems, ...shuffledOlderPoems];
}

/**
 * Fetch poems with smart sorting and pagination support.
 * Optimized: uses server-side pagination & column projection instead of
 * downloading up to 1,000 full poems on every visit/search.
 */
export async function fetchPoemsWithSmartSortPaginated(options = {}) {
  const {
    userId = null,
    search = '',
    page = 1,
    limit = 10
  } = options;

  const cleanSearch = (search || '').trim();
  const offset = (page - 1) * limit;

  // When searching, use server-side filtering + pagination (only fetches `limit` rows!)
  if (cleanSearch) {
    const cleaned = cleanSearch.replace(/[*%]/g, '');
    const pattern = /[,()"\\]/.test(cleaned)
      ? `"*${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}*"`
      : `*${cleaned}*`;

    let query = supabase
      .from('poems')
      .select(POEM_CARD_COLS, { count: 'exact' })
      .order('created_at', { ascending: false });

    if (userId) query = query.eq('user_id', userId);
    if (cleaned) {
      query = query.or(`title.ilike.${pattern},content.ilike.${pattern}`);
    }
    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;
    if (error) throw error;
    const total = typeof count === 'number' ? count : (data || []).length;

    return {
      data: data || [],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNextPage: page < Math.ceil(total / limit),
      hasPrevPage: page > 1
    };
  }

  // Unfiltered Discover: fetch ONLY the requested page (limit rows), then keep
  // recent poems (last 2 days) ordered newest-first and shuffle older poems within the page.
  let query = supabase
    .from('poems')
    .select(POEM_CARD_COLS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (userId) query = query.eq('user_id', userId);

  const { data, error, count } = await query;
  if (error) throw error;

  const pageRows = data || [];
  const total = typeof count === 'number' ? count : pageRows.length;
  const twoDaysAgo = Date.now() - (2 * 24 * 60 * 60 * 1000);

  const recentPoems = [];
  const olderPoems = [];
  for (const poem of pageRows) {
    if (new Date(poem.created_at).getTime() >= twoDaysAgo) {
      recentPoems.push(poem);
    } else {
      olderPoems.push(poem);
    }
  }

  // Shuffle older poems within the page using Fisher-Yates
  for (let i = olderPoems.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [olderPoems[i], olderPoems[j]] = [olderPoems[j], olderPoems[i]];
  }

  return {
    data: [...recentPoems, ...olderPoems],
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    hasNextPage: page < Math.ceil(total / limit),
    hasPrevPage: page > 1
  };
}

/**
 * Fetch a single poem by id
 */
export async function fetchPoemById(id) {
  const { data, error } = await supabase.from('poems').select('*').eq('id', id).single();
  if (error) throw error;
  return data;
}

/**
 * Add a new poem
 */
export async function addPoem({
  title,
  content,
  tags,
  image = null,
  original_image = null,
  aspect_ratio = null,
  prompt_date = null,
  prompt_title = null,
  turnstileToken,
}) {
  return submitTurnstileWrite('poem_submit', turnstileToken, {
    title,
    content,
    tags,
    image,
    original_image,
    aspect_ratio,
    prompt_date,
    prompt_title,
  });
}

/**
 * Update a poem by id
 */
export async function updatePoem(id, { title, content, tags, image, original_image, aspect_ratio }) {
  const updates = { title, content, tags };
  if (image !== undefined) updates.image = image;
  if (original_image !== undefined) updates.original_image = original_image;
  if (aspect_ratio !== undefined) updates.aspect_ratio = aspect_ratio;
  const { data, error } = await supabase.from('poems').update(updates).eq('id', id).select().single();
  if (error) throw error;
  return data;
}

/**
 * Delete a poem by id
 */
export async function deletePoem(id) {
  const { error } = await supabase.from('poems').delete().eq('id', id);
  if (error) throw error;
}

/**
 * Increment views_count for a poem
 */
export async function incrementPoemViews(id) {
  const { error } = await supabase.rpc('increment_views', { poem_id: id });
  if (error) throw error;
}

/**
 * Subscribe to real-time updates for poems (optionally filtered by userId)
 */
export function subscribeToPoems(callback, userId = null) {
  let channel = supabase.channel('poems').on('postgres_changes', { event: '*', schema: 'public', table: 'poems' }, payload => {
    if (!userId || payload.new.user_id === userId) callback(payload);
  });
  channel.subscribe();
  return channel;
}

// ---- Most viewed poem across the entire database (server-sorted, no 1,000-row cap) ----
export async function fetchMostViewedPoem() {
  const { data: poem, error } = await supabase
    .from('poems')
    .select('id,title,content,user_id,views_count,created_at')
    .order('views_count', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!poem) return null;

  const { count: likesCount, error: likeErr } = await supabase
    .from('likes')
    .select('*', { count: 'exact', head: true })
    .eq('poem_id', poem.id);

  return {
    ...poem,
    _likes: !likeErr && typeof likesCount === 'number' ? likesCount : 0,
    _views: poem.views_count || 0,
  };
}

// ---- Trending: poems ranked by engagement (likes + comments + views) ----
// Optimized: fetches top candidates sorted by views_count (no 1,000-row miss),
// fetches engagement only for those candidates, and caches for 60s.
export async function fetchTrendingPoems(limit = 50) {
  if (
    _trendingCache &&
    _trendingCache.limit >= limit &&
    (Date.now() - _trendingCache.fetchedAt) < TRENDING_CACHE_TTL_MS
  ) {
    return _trendingCache.data.slice(0, limit);
  }

  const candidateLimit = Math.max(limit * 3, 150);
  const { data: poems, error } = await supabase
    .from('poems')
    .select(POEM_CARD_COLS)
    .order('views_count', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(candidateLimit);
  if (error) throw error;
  if (!poems || poems.length === 0) return [];

  const candidateIds = poems.map(p => p.id);
  const [likesRes, commentsRes] = await Promise.all([
    supabase.from('likes').select('poem_id').in('poem_id', candidateIds),
    supabase.from('comments').select('poem_id').in('poem_id', candidateIds),
  ]);

  const likeMap = {};
  if (!likesRes.error && likesRes.data) {
    likesRes.data.forEach(l => { likeMap[l.poem_id] = (likeMap[l.poem_id] || 0) + 1; });
  }

  const commentMap = {};
  if (!commentsRes.error && commentsRes.data) {
    commentsRes.data.forEach(c => { commentMap[c.poem_id] = (commentMap[c.poem_id] || 0) + 1; });
  }

  // Score = likes*3 + comments*2 + views*1
  const scored = poems.map(p => ({
    ...p,
    _likes: likeMap[p.id] || 0,
    _comments: commentMap[p.id] || 0,
    _views: p.views_count || 0,
    _score: (likeMap[p.id] || 0) * 3 + (commentMap[p.id] || 0) * 2 + (p.views_count || 0),
  }));
  scored.sort((a, b) => b._score - a._score);

  const result = scored.slice(0, limit);
  _trendingCache = { fetchedAt: Date.now(), limit, data: result };
  return result;
}

// ---- Liked poems for a user, most recent like first ----
export async function fetchLikedPoems(userId) {
  const { data: likes, error: likeErr } = await supabase
    .from('likes')
    .select('poem_id, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (likeErr) throw likeErr;
  if (!likes || likes.length === 0) return [];

  const poemIds = likes.map(l => l.poem_id);
  const { data: poems, error } = await supabase.from('poems').select(POEM_CARD_COLS).in('id', poemIds);
  if (error) throw error;

  // Maintain order by like date
  const poemMap = {};
  (poems || []).forEach(p => { poemMap[p.id] = p; });
  return likes.map(l => poemMap[l.poem_id]).filter(Boolean);
}

// ---- Viewing history for a user, most recent view first ----
export async function fetchViewHistory(userId) {
  const { data, error } = await supabase
    .from('poem_views')
    .select('poem_id, viewed_at')
    .eq('user_id', userId)
    .order('viewed_at', { ascending: false });
  if (error) throw error;
  if (!data || data.length === 0) return [];

  // De-duplicate: keep only the most recent view per poem
  const seen = new Set();
  const uniqueViews = [];
  data.forEach(v => {
    if (!seen.has(v.poem_id)) {
      seen.add(v.poem_id);
      uniqueViews.push(v);
    }
  });

  const poemIds = uniqueViews.map(v => v.poem_id);
  const { data: poems, error: pErr } = await supabase.from('poems').select(POEM_CARD_COLS).in('id', poemIds);
  if (pErr) throw pErr;

  const poemMap = {};
  (poems || []).forEach(p => { poemMap[p.id] = p; });
  return uniqueViews.map(v => poemMap[v.poem_id]).filter(Boolean);
}

// ---- Record a poem view (for history tracking) ----
export async function recordPoemView(poemId, userId) {
  if (!userId) return;
  const { error } = await supabase.from('poem_views').insert([{ poem_id: poemId, user_id: userId }]);
  if (error) console.error('Failed to record view:', error);
}

// ---- Saved poems / Collections ----
export async function fetchSavedPoems(userId) {
  const { data, error } = await supabase
    .from('saved_poems')
    .select('poem_id, collection_id, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  if (!data || data.length === 0) return [];

  const poemIds = [...new Set(data.map(s => s.poem_id))];
  const { data: poems, error: pErr } = await supabase.from('poems').select(POEM_CARD_COLS).in('id', poemIds);
  if (pErr) throw pErr;

  const poemMap = {};
  (poems || []).forEach(p => { poemMap[p.id] = p; });
  return data.map(s => ({ ...poemMap[s.poem_id], _collection_id: s.collection_id, _saved_at: s.created_at })).filter(r => r.id);
}

export async function savePoem(poemId, userId, collectionId = null) {
  const row = { poem_id: poemId, user_id: userId };
  if (collectionId) row.collection_id = collectionId;
  const { data, error } = await supabase.from('saved_poems').insert([row]).select().single();
  if (error) throw error;
  return data;
}

export async function unsavePoem(poemId, userId) {
  const { error } = await supabase.from('saved_poems').delete().eq('poem_id', poemId).eq('user_id', userId);
  if (error) throw error;
}

export async function hasUserSaved(poemId, userId) {
  const { data, error } = await supabase.from('saved_poems').select('id').eq('poem_id', poemId).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return !!data;
}

export async function fetchCollections(userId) {
  const { data, error } = await supabase
    .from('collections')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function createCollection(userId, name, description = '') {
  const { data, error } = await supabase
    .from('collections')
    .insert([{ user_id: userId, name, description }])
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function deleteCollection(id) {
  const { error } = await supabase.from('collections').delete().eq('id', id);
  if (error) throw error;
}

export async function moveSavedPoemToCollection(poemId, userId, collectionId) {
  const { error } = await supabase
    .from('saved_poems')
    .update({ collection_id: collectionId })
    .eq('poem_id', poemId)
    .eq('user_id', userId);
  if (error) throw error;
}

export async function clearCollectionFromSavedPoems(userId, collectionId) {
  const { error } = await supabase
    .from('saved_poems')
    .update({ collection_id: null })
    .eq('user_id', userId)
    .eq('collection_id', collectionId);
  if (error) throw error;
}
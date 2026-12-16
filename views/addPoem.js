import { addPoem } from '../poems.js';
import { currentUser } from '../auth.js';
import { utils } from '../utils.js';
import { navigate } from '../router.js';
import { supabase } from '../utils/supabase.js';
import { requestTurnstileToken } from '../utils/turnstile.js';

export function renderAddPoem(dom, promptTitle = null) {
  if (!currentUser) {
    dom.app.innerHTML = `
      <div class="text-center py-12 animate-fade-in">

        <p style="font-size: 1.25rem; color: var(--text-primary);">You must be logged in to add a poem.</p>
        <button id="login-redirect-btn" class="action-btn action-btn-primary mt-4">Sign In</button>
      </div>`;
    document.getElementById('login-redirect-btn').onclick = () => navigate('/login');
    return;
  }

  const isPrompt = !!promptTitle;
  const decodedTitle = promptTitle ? decodeURIComponent(promptTitle) : '';

  dom.app.innerHTML = `
    <div class="w-full max-w-xl mx-auto animate-fade-in">
      <form id="add-poem-form" class="cozy-card">
        <div class="text-center mb-8">
          ${isPrompt ? `
            <svg width="64" height="64" fill="none" stroke="var(--rust)" stroke-width="2" viewBox="0 0 24 24" style="margin: 0 auto 1rem; display: block;">
              <circle cx="12" cy="12" r="5"/>
              <line x1="12" y1="1" x2="12" y2="3"/>
              <line x1="12" y1="21" x2="12" y2="23"/>
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/>
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
              <line x1="1" y1="12" x2="3" y2="12"/>
              <line x1="21" y1="12" x2="23" y2="12"/>
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/>
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
            </svg>
          ` : `
            <svg width="64" height="64" fill="none" stroke="var(--rust)" stroke-width="2" viewBox="0 0 24 24" style="margin: 0 auto 1rem; display: block;">
              <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>
            </svg>
          `}
          <h2 class="section-header" style="margin-bottom: 0.5rem;">${isPrompt ? 'Write from Prompt' : 'Share Your Words'}</h2>
          <p style="color: var(--text-secondary); font-size: 0.9rem;">${isPrompt ? 'Respond to today\'s writing prompt' : 'Let your thoughts flow freely'}</p>
          ${isPrompt ? `<div style="margin-top: 0.75rem;"><span class="prompt-day-tag"><svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>Prompt: ${utils.escapeHTML(decodedTitle)}</span></div>` : ''}
        </div>
        <div class="flex flex-col gap-5">
          <div>
            <label style="display: block; font-weight: 600; font-size: 0.875rem; color: var(--text-primary); margin-bottom: 0.5rem;">Title</label>
            <input type="text" id="poem-title" class="modern-input" placeholder="Give your poem a title" required />
          </div>
          <div>
            <label style="display: block; font-weight: 600; font-size: 0.875rem; color: var(--text-primary); margin-bottom: 0.5rem;">Your Poem</label>
            <textarea id="poem-content" class="modern-input" placeholder="Write your heart out..." rows="8" required style="resize: vertical; min-height: 200px; font-family: 'EB Garamond', Georgia, serif; font-size: 1.1rem; line-height: 1.8;"></textarea>
          </div>
          <div>
            <label style="display: block; font-weight: 600; font-size: 0.875rem; color: var(--text-primary); margin-bottom: 0.5rem;">Tags</label>
            <input type="text" id="poem-tags" class="modern-input" placeholder="love, nature, reflection (comma separated)" />
          </div>
          <div>
            <label style="display: block; font-weight: 600; font-size: 0.875rem; color: var(--text-primary); margin-bottom: 0.5rem;">Image <span style="color: var(--text-muted); font-weight: 400;">(optional)</span></label>
            <div id="image-upload-area" class="image-upload-area">
              <input type="file" id="poem-image" accept="image/*" style="display: none;" />
              <div id="image-upload-placeholder" class="image-upload-placeholder">
                <svg width="32" height="32" fill="none" stroke="var(--text-muted)" stroke-width="1.5" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
                <span style="font-size: 0.85rem; color: var(--text-muted);">Click or drag to upload an image</span>
              </div>
              <div id="image-preview-container" class="image-preview-container" style="display: none;">
                <img id="image-preview" class="image-preview" style="cursor: pointer;" title="Click to adjust crop" />
                <button type="button" id="recrop-image-btn" class="remove-image-btn" title="Adjust crop" style="right: 2.5rem; background: rgba(0,0,0,0.6);">
                  <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M6 2v4H2"/><path d="M18 22v-4h4"/><path d="M2 6l4-4"/><path d="M22 18l-4 4"/><rect x="6" y="6" width="12" height="12" rx="1"/></svg>
                </button>
                <button type="button" id="remove-image-btn" class="remove-image-btn" title="Remove image">&times;</button>
              </div>
            </div>
          </div>
          <div class="flex gap-3 mt-4">
            <button type="submit" class="action-btn action-btn-primary flex-1 justify-center py-3" style="font-size: 1rem;">
              <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/></svg>
              Publish Poem
            </button>
            <button type="button" id="cancel-btn" class="action-btn action-btn-secondary flex-1 justify-center py-3" style="font-size: 1rem;">
              Cancel
            </button>
          </div>
        </div>
      </form>
    </div>
  `;
  document.getElementById('cancel-btn').onclick = () => navigate('/my-poems');

  // Image upload handling
  const imageInput = document.getElementById('poem-image');
  const uploadArea = document.getElementById('image-upload-area');
  const placeholder = document.getElementById('image-upload-placeholder');
  const previewContainer = document.getElementById('image-preview-container');
  const previewImg = document.getElementById('image-preview');
  const removeBtn = document.getElementById('remove-image-btn');
  const recropBtn = document.getElementById('recrop-image-btn');
  let selectedFile = null;
  let originalFile = null;
  let originalImageSrc = null;
  let chosenAspectRatio = '4:3';

  uploadArea.addEventListener('click', () => { if (!selectedFile) imageInput.click(); });
  uploadArea.addEventListener('dragover', (e) => { e.preventDefault(); uploadArea.classList.add('drag-over'); });
  uploadArea.addEventListener('dragleave', () => { uploadArea.classList.remove('drag-over'); });
  uploadArea.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) handleImageFile(file);
  });
  imageInput.addEventListener('change', () => {
    const file = imageInput.files[0];
    if (file) handleImageFile(file);
  });
  removeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    selectedFile = null;
    originalFile = null;
    originalImageSrc = null;
    chosenAspectRatio = '4:3';
    imageInput.value = '';
    previewContainer.style.display = 'none';
    placeholder.style.display = 'flex';
  });
  // Re-crop: click the crop button or the image itself to re-adjust
  recropBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!originalImageSrc) return;
    const result = await utils.openImageCropper(originalImageSrc, chosenAspectRatio);
    if (result) {
      selectedFile = result.file;
      previewImg.src = result.dataUrl;
      chosenAspectRatio = result.aspectRatio;
      previewImg.style.aspectRatio = '';
    }
  });
  previewImg.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!originalImageSrc) return;
    const result = await utils.openImageCropper(originalImageSrc, chosenAspectRatio);
    if (result) {
      selectedFile = result.file;
      previewImg.src = result.dataUrl;
      chosenAspectRatio = result.aspectRatio;
      previewImg.style.aspectRatio = '';
    }
  });
  async function handleImageFile(file) {
    // Store the original uncropped file and data URL for re-crop
    originalFile = file;
    const reader = new FileReader();
    reader.onload = (e) => { originalImageSrc = e.target.result; };
    reader.readAsDataURL(file);
    const result = await utils.openImageCropper(file);
    if (result) {
      selectedFile = result.file;
      previewImg.src = result.dataUrl;
      chosenAspectRatio = result.aspectRatio;
      previewContainer.style.display = 'block';
      placeholder.style.display = 'none';
    } else {
      imageInput.value = '';
    }
  }

  document.getElementById('add-poem-form').onsubmit = async (e) => {
    e.preventDefault();
    const title = document.getElementById('poem-title').value.trim();
    const content = document.getElementById('poem-content').value.trim();
    const tags = utils.parseTags(document.getElementById('poem-tags').value);
    const submitButton = e.submitter || document.querySelector('#add-poem-form button[type="submit"]');
    utils.showLoading(dom, true);
    if (submitButton) submitButton.disabled = true;
    try {
      let imageUrl = null;
      let originalImageUrl = null;
      if (selectedFile) {
        // Upload cropped image
        const fileExt = selectedFile.name.split('.').pop();
        const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`;
        const { data: uploadData, error: uploadError } = await supabase.storage
          .from('images')
          .upload(fileName, selectedFile, { 
            cacheControl: '3600',
            upsert: true,
            contentType: selectedFile.type
          });
        if (uploadError) {
          console.error('Upload error:', uploadError);
          throw new Error(uploadError.message || 'Failed to upload image');
        }
        const { data: urlData } = supabase.storage.from('images').getPublicUrl(fileName);
        imageUrl = urlData.publicUrl;
        // Upload original uncropped image
        if (originalFile) {
          const origExt = originalFile.name.split('.').pop();
          const origFileName = `original_${Date.now()}-${Math.random().toString(36).substring(7)}.${origExt}`;
          const { error: origUploadError } = await supabase.storage
            .from('images')
            .upload(origFileName, originalFile, {
              cacheControl: '3600',
              upsert: true,
              contentType: originalFile.type
            });
          if (!origUploadError) {
            const { data: origUrlData } = supabase.storage.from('images').getPublicUrl(origFileName);
            originalImageUrl = origUrlData.publicUrl;
          }
        }
      }
      // If written from a daily prompt, store today's date (Philippine time) and prompt title
      let promptDate = null;
      let promptTitleVal = null;
      if (isPrompt) {
        promptDate = new Date().toLocaleString('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).split(',')[0];
        promptTitleVal = decodedTitle;
      }
      const turnstileToken = await requestTurnstileToken('poem_submit');
      if (!turnstileToken) return;
      await addPoem({ title, content, tags, image: imageUrl, original_image: originalImageUrl, aspect_ratio: selectedFile ? chosenAspectRatio : null, prompt_date: promptDate, prompt_title: promptTitleVal, turnstileToken });
      utils.showToast(dom, 'Poem added!');
      setTimeout(() => navigate('/my-poems'), 1000);
    } catch (err) {
      utils.showModal(dom, 'Failed to add poem: ' + (err.message || err));
    } finally {
      utils.showLoading(dom, false);
      if (submitButton) submitButton.disabled = false;
    }
  };
} 
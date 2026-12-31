import React, { useState, useEffect, useRef } from 'react';
import { Heart, MessageSquare, MessageCircle, Send, X, Image as ImageIcon, Circle, Download, Share2, AlignRight, Bone, Sparkles, MoreVertical, Edit3, Trash2, Plus, MoreHorizontal, Bookmark, Camera, Play, Pause, Flag, ShieldAlert, RotateCcw, RotateCw, ArrowLeft, ChevronsLeft, LayoutGrid, Link2, Check, Undo, Redo, Square, Repeat2, Volume2, VolumeX } from 'lucide-react';
import confetti from 'canvas-confetti';
import { getMockDogs, isSameDogName, getDefaultDogAvatar, sanitizePetList, isMockNeighborDog, isDeletedPet } from '../data/mockDogs';
import { useTranslation } from '../i18n/LanguageContext';
import { getMedia, saveMedia, deleteMedia, blobCache } from '../utils/mediaStore';
import { DogProfileModal } from './DogProfileModal';
import { ReportModal, ReportModalTarget } from './ReportModal';
import { isUserBlocked, blockUser } from '../services/moderationService';
import { validateUserContent } from '../utils/profanityFilter';
import { auth, db, storage, COLLECTIONS, STORAGE_KEYS } from '../firebase';
import { doc, getDoc, setDoc, onSnapshot, serverTimestamp, collection, query, orderBy } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { syncGlobalFeedPosts, syncSinglePost, deleteFeedPost, updateFeedPost } from '../services/db';
import { ensureVideoPlayable, uploadVideoToCloud, extractPosterFromVideo, rotateAndCropVideoBlob } from '../services/mediaSync';
import { readFileAsCompressedDataUrl } from '../utils/imageCompress';
import { OwnerNoteModal } from './OwnerNoteModal';
import '../styles/OwnerNoteModal.css';

const PENDING_POST_IDS_KEY = 'WALWAL_PENDING_POST_IDS';

const getPendingPostIds = (): string[] => {
  try {
    const raw = localStorage.getItem(PENDING_POST_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const addPendingPostId = (postId?: string) => {
  if (!postId) return;
  const ids = getPendingPostIds();
  if (!ids.includes(postId)) {
    localStorage.setItem(PENDING_POST_IDS_KEY, JSON.stringify([...ids, postId]));
  }
};

const removePendingPostId = (postId?: string) => {
  if (!postId) return;
  const ids = getPendingPostIds();
  if (ids.includes(postId)) {
    localStorage.setItem(PENDING_POST_IDS_KEY, JSON.stringify(ids.filter(id => id !== postId)));
  }
};

export interface SnapsViewProps {
  snapsDraft?: { dog: any, thought: string, image?: string, poster?: string, isVideo?: boolean } | null;
  feedDraft?: { dog: any, thought: string, image?: string, poster?: string, isVideo?: boolean } | null;
  handleClearFeedDraft?: () => void;
  onClearFeedDraft?: () => void;
  onClearSnapsDraft?: () => void;
  onRetake?: () => void;
}

export type FeedViewProps = SnapsViewProps;

const saveAndSyncUserPosts = (posts: any[]) => {
  const sanitized = posts.map(p => {
    if (p.isVideo && p.feedImage && typeof p.feedImage === 'string' && p.feedImage.startsWith('blob:')) {
      return {
        ...p,
        feedImage: p.originalFeedImage || `indexeddb:${p.id}`
      };
    }
    return p;
  });
  localStorage.setItem(STORAGE_KEYS.SNAPS_POSTS, JSON.stringify(sanitized));
  localStorage.setItem(STORAGE_KEYS.FEED_POSTS, JSON.stringify(sanitized));
  syncGlobalFeedPosts(sanitized).catch(console.error);
};


const compressImageForFirestore = (dataUrl: string): Promise<string> => {
  return new Promise((resolve) => {
    if (!dataUrl || !dataUrl.startsWith('data:image')) {
      return resolve(dataUrl);
    }
    const img = new Image();
    img.onload = () => {
      const maxW = 720;
      let w = img.width;
      let h = img.height;
      if (w > maxW) {
        h = Math.round((h * maxW) / w);
        w = maxW;
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.75));
      } else {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
};

const formatSocialCount = (num: number = 0, lang: string = 'ko'): string => {
  if (!num || num <= 0) return '0';
  if (lang === 'ko') {
    if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, '') + '만';
    if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + '천';
    return num.toLocaleString();
  }
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return num.toLocaleString();
};

const cleanForFirestore = (obj: any): any => {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj
      .filter(item => item !== undefined)
      .map(item => cleanForFirestore(item));
  }
  const result: any = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'isMine') continue; // Never persist client-relative isMine to Firestore
    if (val !== undefined) {
      result[key] = cleanForFirestore(val);
    }
  }
  return result;
};

const deduplicateComments = (comments: any[]): any[] => {
  if (!Array.isArray(comments) || comments.length === 0) return [];
  const seenIds = new Set<string>();
  const result: any[] = [];

  for (const c of comments) {
    if (!c) continue;
    const cId = String(c.id || '');
    if (cId && seenIds.has(cId)) continue;
    if (cId) seenIds.add(cId);

    // Filter duplicate submissions (same author, same parent, same text within 5s)
    const isDuplicate = result.some(prev => {
      const sameAuthor = prev.author === c.author;
      const sameText = (prev.text || '').trim() === (c.text || '').trim();
      const sameParent = String(prev.parentId || '') === String(c.parentId || '');
      const timeDiff = Math.abs(Number(prev.id) - Number(c.id));
      return sameAuthor && sameText && sameParent && !isNaN(timeDiff) && timeDiff < 5000;
    });

    if (!isDuplicate) {
      result.push(c);
    }
  }
  return result;
};

const stripQuotes = (text?: string): string => {
  if (!text) return '';
  return text.replace(/^["'“”«»\s]+|["'“”«»\s]+$/g, '').trim();
};

const isMyFeedPost = (_post: any): boolean => {
  return true;
};

/**
 * 캔버스를 이용해 이미지를 좌/우 90도 단위로 회전하고, 원하는 종횡비(1:1, 9:16, 16:9, 원본)로 정밀 크롭합니다.
 */
export function transformImage(
  img: HTMLImageElement,
  rotation: number,
  cropRatio: 'original' | '1:1' | '9:16' | '16:9'
): string {
  const normRot = ((rotation % 360) + 360) % 360;
  const isSwap = normRot === 90 || normRot === 270;

  const rotatedW = isSwap ? img.naturalHeight : img.naturalWidth;
  const rotatedH = isSwap ? img.naturalWidth : img.naturalHeight;

  let targetAspect = rotatedW / rotatedH;
  if (cropRatio === '1:1') {
    targetAspect = 1;
  } else if (cropRatio === '9:16') {
    targetAspect = 9 / 16;
  } else if (cropRatio === '16:9') {
    targetAspect = 16 / 9;
  }

  let cropW = rotatedW;
  let cropH = rotatedH;
  const currentAspect = rotatedW / rotatedH;

  if (cropRatio !== 'original') {
    if (currentAspect > targetAspect) {
      cropH = rotatedH;
      cropW = Math.round(cropH * targetAspect);
    } else {
      cropW = rotatedW;
      cropH = Math.round(cropW / targetAspect);
    }
  }

  // 1단계: 원본 이미지를 회전 각도에 맞게 온전히 렌더링하는 기본 회전 캔버스
  const rotCanvas = document.createElement('canvas');
  rotCanvas.width = rotatedW;
  rotCanvas.height = rotatedH;
  const rotCtx = rotCanvas.getContext('2d');
  if (!rotCtx) return img.src;

  rotCtx.imageSmoothingEnabled = true;
  rotCtx.imageSmoothingQuality = 'high';
  rotCtx.translate(rotatedW / 2, rotatedH / 2);
  rotCtx.rotate((normRot * Math.PI) / 180);
  rotCtx.drawImage(
    img,
    -img.naturalWidth / 2,
    -img.naturalHeight / 2,
    img.naturalWidth,
    img.naturalHeight
  );

  // 2단계: 강아지 생각(AI 말풍선) 및 얼굴이 위치한 상단(Top) 영역을 우선 보존하는 스마트 크롭
  let offsetX = 0;
  let offsetY = 0;

  if (normRot === 0) {
    // 세로 정방향: 상단 0px(말풍선 영역)을 최우선으로 보존하여 크롭
    offsetX = Math.max(0, Math.round((rotatedW - cropW) / 2));
    offsetY = 0;
  } else if (normRot === 90) {
    // 오른쪽 90도 회전: 원본의 상단(말풍선)이 우측 끝으로 회전하므로 우측 우선 정렬
    offsetX = Math.max(0, Math.round(rotatedW - cropW));
    offsetY = Math.max(0, Math.round((rotatedH - cropH) / 2));
  } else if (normRot === 180) {
    // 180도 회전: 원본 상단이 하단으로 가므로 하단 우선 정렬
    offsetX = Math.max(0, Math.round((rotatedW - cropW) / 2));
    offsetY = Math.max(0, Math.round(rotatedH - cropH));
  } else if (normRot === 270) {
    // 왼쪽 90도(270도) 회전: 원본 상단이 좌측으로 가므로 좌측 우선 정렬
    offsetX = 0;
    offsetY = Math.max(0, Math.round((rotatedH - cropH) / 2));
  }

  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = Math.max(1, cropW);
  finalCanvas.height = Math.max(1, cropH);
  const finalCtx = finalCanvas.getContext('2d');
  if (!finalCtx) return rotCanvas.toDataURL('image/jpeg', 0.95);

  finalCtx.imageSmoothingEnabled = true;
  finalCtx.imageSmoothingQuality = 'high';
  finalCtx.drawImage(
    rotCanvas,
    offsetX,
    offsetY,
    cropW,
    cropH,
    0,
    0,
    cropW,
    cropH
  );

  return finalCanvas.toDataURL('image/jpeg', 0.95);
}

const FeedVideoCard: React.FC<{ post: any }> = ({ post }) => {
  const [videoSrc, setVideoSrc] = useState<string | null>(() => {
    if (post.feedImage && typeof post.feedImage === 'string' && (post.feedImage.startsWith('blob:') || (post.feedImage.startsWith('http') && !post.feedImage.endsWith('.jpg') && !post.feedImage.endsWith('.jpeg') && !post.feedImage.endsWith('.png')))) {
      return post.feedImage;
    }
    return null;
  });
  const isPostAudioMuted = Boolean(post.isAudioMuted);
  const [isMuted, setIsMuted] = useState<boolean>(true);
  const effectiveMuted = isPostAudioMuted || isMuted;
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [showPlayIcon, setShowPlayIcon] = useState<boolean>(false);
  const [posterSrc, setPosterSrc] = useState<string | null>(post.poster || null);
  const [naturalAspect, setNaturalAspect] = useState<number | null>(null);
  const [containerDim, setContainerDim] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  // Video resolution and automatic cloud chunk upload if needed
  useEffect(() => {
    let isMounted = true;
    let retryTimer: any = null;

    const attemptLoad = () => {
      ensureVideoPlayable(post).then((playable) => {
        if (!isMounted) return;
        if (playable) {
          setVideoSrc(playable);
          post.feedImage = playable;

          // If this client resolved the blob from IndexedDB or memory, but Firestore doesn't have chunks yet, upload them
          if (!post.hasCloudMedia || post.feedImage?.startsWith('indexeddb:')) {
            try {
              const b = blobCache.get(post.id) || blobCache.get(playable);
              if (b) {
                uploadVideoToCloud(String(post.id), b).catch(console.warn);
              } else {
                getMedia(String(post.id)).then(blob => {
                  if (blob) uploadVideoToCloud(String(post.id), blob).catch(console.warn);
                }).catch(() => { });
              }
            } catch (e) { }
          }

          extractPosterFromVideo(playable).then(p => {
            if (isMounted && p) {
              setPosterSrc(p);
              post.poster = p;
            }
          }).catch(() => { });
        } else if (post.isVideo) {
          retryTimer = setTimeout(attemptLoad, 3000);
        }
      });
    };

    if (!videoSrc) {
      attemptLoad();
    } else if (!post.hasCloudMedia) {
      // Already has videoSrc, ensure cloud sync
      try {
        const b = blobCache.get(post.id) || blobCache.get(videoSrc);
        if (b) {
          uploadVideoToCloud(String(post.id), b).catch(console.warn);
        }
      } catch (e) { }
    }

    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [post, videoSrc]);

  // Ensure DOM video muted property is set immediately on mount (fixes mobile browser autoplay policy)
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = effectiveMuted;
      videoRef.current.defaultMuted = effectiveMuted;
      (videoRef.current as any).playsInline = true;
    }
  }, [videoSrc, effectiveMuted]);

  // Viewport IntersectionObserver: auto-play video when in view, pause when scrolled away
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const video = videoRef.current;
        if (!video) return;

        if (entry.isIntersecting && entry.intersectionRatio >= 0.4) {
          video.muted = effectiveMuted;
          video.defaultMuted = effectiveMuted;
          const playPromise = video.play();
          if (playPromise !== undefined) {
            playPromise.then(() => {
              setIsPlaying(true);
            }).catch(() => {
              // Browser may require user interaction for unmuted, retry muted
              video.muted = true;
              setIsMuted(true);
              video.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
            });
          }
        } else if (!entry.isIntersecting || entry.intersectionRatio < 0.2) {
          video.pause();
          setIsPlaying(false);
        }
      });
    }, { threshold: [0.2, 0.4] });

    observer.observe(container);
    return () => observer.disconnect();
  }, [videoSrc, effectiveMuted]);

  useEffect(() => {
    if (!containerRef.current) return;
    const updateDim = () => {
      if (containerRef.current) {
        setContainerDim({
          w: containerRef.current.clientWidth,
          h: containerRef.current.clientHeight
        });
      }
    };
    updateDim();
    const ro = new ResizeObserver(updateDim);
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  const normRot = ((Number(post.rotation) || 0) % 360 + 360) % 360;
  const isSwap = normRot === 90 || normRot === 270;

  // Calculate target aspect ratio for container so there are NO dead black letterboxes
  let containerAspect: string;
  if (post.cropRatio === '1:1') {
    containerAspect = '1 / 1';
  } else if (post.cropRatio === '9:16') {
    containerAspect = '9 / 16';
  } else if (post.cropRatio === '16:9') {
    containerAspect = '16 / 9';
  } else {
    if (naturalAspect) {
      containerAspect = isSwap ? `${1 / naturalAspect}` : `${naturalAspect}`;
    } else {
      containerAspect = isSwap ? '16 / 9' : '4 / 5';
    }
  }

  // Media transform style to guarantee 100% full coverage without black margins
  const mediaStyle: React.CSSProperties = isSwap && containerDim.w > 0 && containerDim.h > 0
    ? {
      position: 'absolute',
      top: '50%',
      left: '50%',
      width: `${containerDim.h}px`,
      height: `${containerDim.w}px`,
      transform: `translate(-50%, -50%) rotate(${normRot}deg)`,
      objectFit: 'cover',
      objectPosition: normRot === 90 ? 'center right' : normRot === 270 ? 'center left' : 'center',
      display: 'block'
    }
    : {
      width: '100%',
      height: '100%',
      objectFit: 'cover',
      objectPosition: normRot === 180 ? 'bottom center' : 'top center',
      transform: normRot ? `rotate(${normRot}deg)` : undefined,
      display: 'block'
    };

  const handleTogglePlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    const video = videoRef.current;
    if (!video) return;

    if (video.paused) {
      video.muted = effectiveMuted;
      video.play().then(() => {
        setIsPlaying(true);
        setShowPlayIcon(true);
        setTimeout(() => setShowPlayIcon(false), 700);
      }).catch(() => {
        video.muted = true;
        video.play().then(() => setIsPlaying(true)).catch(console.warn);
      });
    } else {
      video.pause();
      setIsPlaying(false);
      setShowPlayIcon(true);
      setTimeout(() => setShowPlayIcon(false), 700);
    }
  };

  return (
    <div
      ref={containerRef}
      className="snaps-feed-media-container"
      style={{
        aspectRatio: containerAspect,
        width: '100%',
        maxHeight: '75vh',
        overflow: 'hidden',
        position: 'relative',
        zIndex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#0f172a',
        cursor: 'pointer'
      }}
      onClick={handleTogglePlay}
    >
      {videoSrc ? (
        <video
          ref={videoRef}
          src={videoSrc}
          poster={posterSrc || undefined}
          autoPlay
          loop
          muted={effectiveMuted}
          playsInline
          className="snaps-feed-media"
          style={mediaStyle}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (isPostAudioMuted) v.muted = true;
            if (v.videoWidth && v.videoHeight) {
              setNaturalAspect(v.videoWidth / v.videoHeight);
            }
          }}
          onVolumeChange={(e) => {
            if (isPostAudioMuted && !e.currentTarget.muted) {
              e.currentTarget.muted = true;
            }
          }}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
        />
      ) : posterSrc ? (
        <img
          src={posterSrc}
          alt={post.name || 'Snap'}
          className="snaps-feed-media"
          style={mediaStyle}
        />
      ) : (
        <img
          src={post.avatar || getDefaultDogAvatar()}
          alt={post.name || 'Snap'}
          className="snaps-feed-media snaps-album-fallback"
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      )}

      {/* Audio Mute/Unmute Button in bottom-right corner */}
      {videoSrc && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (isPostAudioMuted) {
              if (videoRef.current) {
                videoRef.current.muted = true;
                videoRef.current.defaultMuted = true;
              }
              setIsMuted(true);
              return;
            }
            const nextMuted = !isMuted;
            setIsMuted(nextMuted);
            if (videoRef.current) {
              videoRef.current.muted = nextMuted;
              videoRef.current.defaultMuted = nextMuted;
              if (!nextMuted && videoRef.current.paused) {
                videoRef.current.play().then(() => setIsPlaying(true)).catch(() => { });
              }
            }
          }}
          style={{
            position: 'absolute',
            bottom: '12px',
            right: '12px',
            background: 'rgba(0, 0, 0, 0.65)',
            backdropFilter: 'blur(8px)',
            border: 'none',
            borderRadius: '50%',
            width: '34px',
            height: '34px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#fff',
            zIndex: 10,
            boxShadow: '0 2px 6px rgba(0,0,0,0.3)',
            cursor: isPostAudioMuted ? 'default' : 'pointer',
            opacity: isPostAudioMuted ? 0.55 : 1
          }}
          title={isPostAudioMuted ? '소리 없는 영상' : (effectiveMuted ? '음소거 해제' : '음소거')}
        >
          {effectiveMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
        </button>
      )}

      {/* Centered Play Button Overlay when paused or tapped */}
      {videoSrc && (!isPlaying || showPlayIcon) && (
        <div
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            background: 'rgba(0,0,0,0.5)',
            backdropFilter: 'blur(4px)',
            borderRadius: '50%',
            padding: '16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
            transition: 'opacity 0.25s ease'
          }}
        >
          {isPlaying ? <Pause size={28} fill="#fff" color="#fff" /> : <Play size={28} fill="#fff" color="#fff" style={{ marginLeft: '3px' }} />}
        </div>
      )}
    </div>
  );
};

const readStoredPetsList = (): any[] => {
  try {
    const saved = localStorage.getItem('WALWAL_PETS');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) { }
  return [];
};

const buildPetOptions = (rawMyPets: any[], language: 'ko' | 'en' | 'ja' | 'es' | 'fr' | 'zh') => {
  if (rawMyPets.length === 0) return [];
  const myPets = sanitizePetList(rawMyPets, language);
  const mockDogs = getMockDogs(language);
  return myPets.map((p: any) => {
    const mock = mockDogs.find(m => isSameDogName(m.name, p.name));
    const avatar = p.avatar || mock?.avatar || getDefaultDogAvatar(p.name || p.breed);
    return {
      id: p.id || p.name,
      name: p.name,
      breed: p.breed,
      ownerName: p.name,
      avatar,
      age: p.age ? String(p.age).replace(/[^0-9]/g, '') : '1',
      gender: p.gender || mock?.gender || 'male',
      personality: p.personality || p.tags || mock?.personality || ['#댕댕이']
    };
  });
};

export const SnapsView: React.FC<SnapsViewProps> = ({ snapsDraft: propSnapsDraft, feedDraft: propFeedDraft, onClearFeedDraft: propOnClearFeedDraft, onClearSnapsDraft: propOnClearSnapsDraft, handleClearFeedDraft: propHandleClearFeedDraft, onRetake }) => {
  const { t, language } = useTranslation();

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const commentImageInputRef = React.useRef<HTMLInputElement>(null);
  const [localFeedDraft, setLocalFeedDraft] = useState<any | null>(null);
  const [isDraftVideoMuted, setIsDraftVideoMuted] = useState<boolean>(false);
  const feedDraft = propSnapsDraft || propFeedDraft || localFeedDraft;

  const handleCommentImageSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const compressed = await readFileAsCompressedDataUrl(file, 720, 0.78);
        if (compressed) setModalCommentImage(compressed);
      } catch {
        // ignore read error
      }
    }
    if (e.target) e.target.value = '';
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!petOptions || petOptions.length === 0) {
      alert(language === 'ko'
        ? '등록된 내 반려견이 없습니다.\n마이펫 탭에서 먼저 반려견을 등록해 주세요!'
        : 'No registered pet found. Please register your pet in My Pet first!');
      if (e.target) e.target.value = '';
      window.dispatchEvent(new CustomEvent('walwal_switch_tab', { detail: 'profile' }));
      return;
    }
    const file = e.target.files?.[0];
    if (file) {
      const isVid = file.type.startsWith('video');
      if (isVid) {
        const videoUrl = URL.createObjectURL(file);
        blobCache.set(videoUrl, file);
        extractPosterFromVideo(videoUrl).then(poster => {
          setLocalFeedDraft({
            dog: myDog,
            thought: '',
            image: videoUrl,
            poster: poster || undefined,
            isVideo: true
          });
        }).catch(() => {
          setLocalFeedDraft({
            dog: myDog,
            thought: '',
            image: videoUrl,
            isVideo: true
          });
        });
      } else {
        readFileAsCompressedDataUrl(file, 1080, 0.8).then(compressed => {
          if (compressed) {
            setLocalFeedDraft({ dog: myDog, thought: '', image: compressed, isVideo: false });
          }
        }).catch(() => {
          // ignore read error
        });
      }
    }
    if (e.target) e.target.value = '';
  };

  const handleClearFeedDraft = () => {
    if (propOnClearFeedDraft) propOnClearFeedDraft();
    if (propHandleClearFeedDraft) propHandleClearFeedDraft();
    if (localFeedDraft) setLocalFeedDraft(null);
  };

  const handleRetake = () => {
    handleClearFeedDraft();
    if (onRetake) {
      onRetake();
    } else {
      window.dispatchEvent(new CustomEvent('walwal_switch_tab', { detail: 'ar' }));
    }
  };


  const [rawMyPets, setRawMyPets] = useState<any[]>(() => readStoredPetsList());

  // 내 반려견 목록 (개별 강아지들) - localStorage 최신 데이터 반영
  const petOptions = React.useMemo(() => buildPetOptions(rawMyPets, language), [rawMyPets, language]);

  const myDog = petOptions[0] || null;

  // 내가 작성한 로컬 게시물 ID 집합 조회 (공용 피드 캐시는 절대 포함하지 않음)
  const getMyPostIds = (): Set<string> => {
    const ids = new Set<string>();
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.MY_POST_IDS);
      if (saved) JSON.parse(saved).forEach((id: any) => ids.add(String(id)));
    } catch (e) { }
    return ids;
  };

  // 게시물이 현재 사용자의 게시물인지 검증하는 오너십 판정 함수 (계정 전환 시 로컬 캐시 오염 완벽 차단)
  const checkIsMyPost = React.useCallback((post: any): boolean => {
    if (!post) return false;
    const currentUserId = auth.currentUser?.uid || localStorage.getItem('walwal_user_id') || '';
    const currentUserEmail = (auth.currentUser?.email || localStorage.getItem('WALWAL_USER_EMAIL') || localStorage.getItem('walwal_user_email') || '').toLowerCase().trim();

    const postEmail = (post.userEmail || post.ownerEmail || post.authorEmail || '').toLowerCase().trim();
    const postUid = post.userId || post.ownerId || post.authorId || '';

    // 1. 타인의 소유자 정보(이메일/UID)가 명시되어 현재 로그인 계정과 다르면 무조건 타인의 글
    // (이전 계정으로 같은 브라우저에서 올렸던 로컬 MY_POST_IDS가 남아있어도 절대 내 글로 판정하지 않음)
    if (postEmail && currentUserEmail && postEmail !== currentUserEmail) return false;
    if (postUid && currentUserId && postUid !== 'guest_user' && currentUserId !== 'guest_user' && postUid !== currentUserId) return false;

    // 2. 작성자 이메일이 현재 로그인 이메일과 일치하는 경우
    if (postEmail && currentUserEmail && postEmail === currentUserEmail) {
      if (petOptions && petOptions.length > 0) {
        const matchesPet = petOptions.some((p: any) =>
          (post.petId && p.id === post.petId) ||
          (post.dogId && p.id === post.dogId) ||
          isSameDogName(p.name, post.name) ||
          isSameDogName(p.ownerName, post.ownerName)
        );
        if (matchesPet) return true;
        try {
          const historicNames = JSON.parse(localStorage.getItem('WALWAL_HISTORIC_PET_NAMES') || '[]');
          if (historicNames.some((hn: string) => isSameDogName(hn, post.name))) return true;
        } catch (e) { }
        return false;
      }
      return true;
    }

    // 3. 작성자 UID가 현재 로그인 UID와 일치하는 경우
    if (postUid && currentUserId && postUid === currentUserId && currentUserId !== 'guest_user') {
      if (petOptions && petOptions.length > 0) {
        const matchesPet = petOptions.some((p: any) =>
          (post.petId && p.id === post.petId) ||
          (post.dogId && p.id === post.dogId) ||
          isSameDogName(p.name, post.name)
        );
        if (matchesPet) return true;
        try {
          const historicNames = JSON.parse(localStorage.getItem('WALWAL_HISTORIC_PET_NAMES') || '[]');
          if (historicNames.some((hn: string) => isSameDogName(hn, post.name))) return true;
        } catch (e) { }
        return false;
      }
      return true;
    }

    // 4. 이메일/UID가 비어있는 레거시 글인 경우: 현재 로그인 계정에 실제로 등록된 내 반려견과 일치할 때만 인정
    if (petOptions && petOptions.length > 0) {
      const matchesMyPet = petOptions.some((p: any) => {
        const petOwner = (p.ownerEmail || '').toLowerCase().trim();
        if (petOwner && currentUserEmail && petOwner !== currentUserEmail) return false;
        return (
          (post.petId && p.id === post.petId) ||
          (post.dogId && p.id === post.dogId) ||
          isSameDogName(p.name, post.name)
        );
      });
      return matchesMyPet;
    }

    // 5. 반려견이 0마리이고 작성자 이메일/UID도 없는 순수 로컬 글일 때만 MY_POST_IDS 보조 확인
    if (!postEmail && (!postUid || postUid === 'guest_user')) {
      const myIds = getMyPostIds();
      if (post.id && myIds.has(String(post.id))) return true;
    }

    return false;
  }, [petOptions]);

  const [feedPosts, setFeedPosts] = useState<any[]>([]);

  // 피드 상호작용 (좋아요, 댓글, 공유 수) 로컬 스토리지 헬퍼
  const getStoredInteractions = (): Record<string, any> => {
    try {
      const saved = localStorage.getItem('WALWAL_FEED_INTERACTIONS');
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  };

  const saveFeedInteraction = (postId: string, update: Partial<{ liked: boolean; likes: number; comments: any[]; shares: number }>) => {
    try {
      const current = getStoredInteractions();
      current[postId] = {
        ...(current[postId] || {}),
        ...update
      };
      localStorage.setItem('WALWAL_FEED_INTERACTIONS', JSON.stringify(current));
    } catch (e) {
      console.error('Failed to save feed interaction:', e);
    }
  };

  const isMockDummyPost = (p: any): boolean => {
    if (!p) return true;
    const id = String(p.id || '');
    if (id === 'test_post_1791081404195') return true;
    const name = (p.name || p.dog?.name || '').trim();
    if (name === 'Test Dog') return true;
    return false;
  };

  const getDeletedPostIds = (): Set<string> => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.DELETED_POST_IDS);
      const ids: any[] = saved ? JSON.parse(saved) : [];
      return new Set(['test_post_1791081404195', ...ids.map(String)]);
    } catch (e) {
      return new Set(['test_post_1791081404195']);
    }
  };

  const addDeletedPostId = (id: any) => {
    try {
      const current = Array.from(getDeletedPostIds());
      const strId = String(id);
      if (!current.includes(strId)) {
        current.push(strId);
        localStorage.setItem(STORAGE_KEYS.DELETED_POST_IDS, JSON.stringify(current));
      }
    } catch (e) { }
  };

  const checkIsMyPostRef = useRef<(post: any) => boolean>(() => false);
  const loadPostsWithMediaRef = useRef<(postsToLoad: any[]) => void>(() => {});
  const loadLocalRef = useRef<() => void>(() => {});

  React.useEffect(() => {
    // 1. Immediately render cached posts synchronously so feed displays instantly
    loadLocalRef.current();

    const handleFeedUpdate = () => {
      setFeedPosts(prev => {
        const deletedIds = getDeletedPostIds();
        if (prev && prev.length > 0) {
          return prev.filter(p => p && !deletedIds.has(String(p.id)) && !isMockDummyPost(p));
        }
        loadLocalRef.current();
        return prev;
      });
    };

    window.addEventListener('walwal_snaps_updated', handleFeedUpdate);
    window.addEventListener('walwal_feed_updated', handleFeedUpdate);
    window.addEventListener('storage', handleFeedUpdate);



    let unsubscribe: any = null;
    try {
      unsubscribe = onSnapshot(collection(db, COLLECTIONS.POSTS), (querySnapshot) => {
        try {
          const deletedIds = getDeletedPostIds();

          const getPostTime = (p: any): number => {
            if (!p) return 0;
            const t = p.createdAt || p.clientCreatedAt;
            if (t) {
              if (typeof t.toDate === 'function') return t.toDate().getTime();
              if (t.seconds) return t.seconds * 1000;
              const parsed = new Date(t).getTime();
              if (!isNaN(parsed) && parsed > 0) return parsed;
            }
            if (p.id && typeof p.id === 'string' && p.id.startsWith('post_')) {
              const num = parseInt(p.id.replace('post_', ''), 10);
              if (!isNaN(num) && num > 1000000000000) return num;
            }
            return 0;
          };

          const remotePosts: any[] = [];
          querySnapshot.forEach(docSnap => {
            if (deletedIds.has(String(docSnap.id))) return;
            const data = docSnap.data();
            if (data?.isDeleted || isMockDummyPost({ ...data, id: docSnap.id })) return;

            const isMine = checkIsMyPostRef.current({ ...data, id: docSnap.id });
            let createdAt = data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : (data.createdAt || data.clientCreatedAt);
            if (!createdAt && docSnap.id.startsWith('post_')) {
              const num = parseInt(docSnap.id.replace('post_', ''), 10);
              if (!isNaN(num) && num > 1000000000000) {
                createdAt = new Date(num).toISOString();
              }
            }
            remotePosts.push({
              ...data,
              id: docSnap.id,
              isMine,
              createdAt: createdAt || new Date().toISOString()
            });
          });

          // Preserve and auto-upload ONLY genuinely unsynced offline posts (never resurrect deleted remote posts)
          try {
            const pendingIds = new Set(getPendingPostIds());
            remotePosts.forEach(rp => {
              if (pendingIds.has(String(rp.id))) {
                removePendingPostId(String(rp.id));
                pendingIds.delete(String(rp.id));
              }
            });

            if (pendingIds.size > 0) {
              const savedLocal = localStorage.getItem(STORAGE_KEYS.SNAPS_POSTS) || localStorage.getItem(STORAGE_KEYS.FEED_POSTS);
              if (savedLocal) {
                const localList = JSON.parse(savedLocal);
                if (Array.isArray(localList)) {
                  localList.forEach((lp: any) => {
                    if (!lp || !lp.id || !pendingIds.has(String(lp.id)) || deletedIds.has(String(lp.id)) || lp.isDeleted || isMockDummyPost(lp)) return;
                    const existsRemote = remotePosts.some(rp => String(rp.id) === String(lp.id));
                    if (!existsRemote) {
                      remotePosts.push({
                        ...lp,
                        isMine: checkIsMyPostRef.current(lp),
                        createdAt: lp.createdAt || lp.clientCreatedAt || new Date().toISOString()
                      });
                      // Upload pending local post & media to Cloud Firestore
                      (async () => {
                        try {
                          let feedImageToSave = lp.isVideo ? `indexeddb:${lp.id}` : (lp.feedImage || lp.poster || '');
                          let posterToSave = lp.poster || (!lp.isVideo ? lp.feedImage : '') || '';
                          if ((!feedImageToSave || feedImageToSave.startsWith('blob:')) && !lp.isVideo) {
                            const mediaBlob = await getMedia(String(lp.id)).catch(() => null);
                            if (mediaBlob) {
                              const dataUrl = await new Promise<string>((res) => {
                                const reader = new FileReader();
                                reader.onloadend = () => res(String(reader.result || ''));
                                reader.onerror = () => res('');
                                reader.readAsDataURL(mediaBlob);
                              });
                              if (dataUrl) {
                                const compressed = await compressImageForFirestore(dataUrl).catch(() => dataUrl);
                                feedImageToSave = compressed;
                                posterToSave = compressed;
                              }
                            }
                          }
                          const cleanPost = cleanForFirestore({
                            ...lp,
                            feedImage: feedImageToSave,
                            poster: posterToSave || lp.avatar || '',
                            createdAt: null
                          });
                          delete cleanPost.createdAt;
                          await setDoc(doc(db, COLLECTIONS.POSTS, String(lp.id)), {
                            ...cleanPost,
                            createdAt: lp.clientCreatedAt || lp.createdAt || serverTimestamp()
                          }, { merge: true });
                          removePendingPostId(String(lp.id));

                          if (lp.isVideo) {
                            const vBlob = blobCache.get(lp.id) || await getMedia(String(lp.id)).catch(() => null);
                            if (vBlob) {
                              await uploadVideoToCloud(String(lp.id), vBlob);
                            }
                          }
                        } catch (syncErr) {
                          console.warn('Auto-sync local post to Firestore error:', syncErr);
                        }
                      })();
                    }
                  });
                }
              }
            }
          } catch (mergeErr) {
            console.warn('Local post merge check error:', mergeErr);
          }

          remotePosts.sort((a, b) => getPostTime(b) - getPostTime(a));

          // Update local cache with latest Firestore remotePosts (Single Source of Truth)
          try {
            const lightPosts = remotePosts.slice(0, 50).map(p => ({
              ...p,
              feedImage: (typeof p.feedImage === 'string' && p.feedImage.length > 50000 && p.poster) ? p.poster : p.feedImage
            }));
            localStorage.setItem(STORAGE_KEYS.SNAPS_POSTS, JSON.stringify(lightPosts));
            localStorage.setItem(STORAGE_KEYS.FEED_POSTS, JSON.stringify(lightPosts));
          } catch (lsErr) { }

          loadPostsWithMediaRef.current(remotePosts);
        } catch (snapErr) {
          console.error('Error handling Firestore onSnapshot:', snapErr);
          loadLocalRef.current();
        }
      }, (error) => {
        console.warn('Firestore snapshot error, falling back to local storage:', error);
        loadLocalRef.current();
      });
    } catch (e) {
      console.error('Firestore init error, using local storage:', e);
      loadLocalRef.current();
    }

    return () => {
      if (unsubscribe) unsubscribe();
      window.removeEventListener('walwal_snaps_updated', handleFeedUpdate);
      window.removeEventListener('walwal_feed_updated', handleFeedUpdate);
      window.removeEventListener('storage', handleFeedUpdate);
    };
  }, [language]);

  const loadPostsWithMedia = (postsToLoad: any[]) => {
    try {
      if (!postsToLoad || !Array.isArray(postsToLoad)) {
        setFeedPosts([]);
        return;
      }
      const interactions = getStoredInteractions();
      const deletedIds = getDeletedPostIds();
      const getPostTime = (p: any): number => {
        if (!p) return 0;
        const t = p.createdAt || p.clientCreatedAt;
        if (!t) return 0;
        if (typeof t.toDate === 'function') return t.toDate().getTime();
        if (t.seconds) return t.seconds * 1000;
        const parsed = new Date(t).getTime();
        return isNaN(parsed) ? 0 : parsed;
      };

      const processedPosts = postsToLoad
        .filter(item => item && !deletedIds.has(String(item.id)))
        .map(item => ({ ...item, isMine: checkIsMyPost(item) }))
        .sort((a, b) => getPostTime(b) - getPostTime(a));

      let myLikedPostIds = new Set<string>();
      try {
        const savedLiked = localStorage.getItem('WALWAL_LIKED_POST_IDS');
        if (savedLiked) myLikedPostIds = new Set(JSON.parse(savedLiked).map(String));
      } catch (e) { }

      for (let i = 0; i < processedPosts.length; i++) {
        const post = processedPosts[i];
        // 1. Single source of truth: likes and comments come directly from Firestore
        post.likes = typeof post.likes === 'number' ? post.likes : (interactions[post.id]?.likes || 0);
        const remoteComms = Array.isArray(post.comments) ? post.comments : [];
        const localComms = Array.isArray(interactions[post.id]?.comments) ? interactions[post.id].comments : [];
        post.comments = deduplicateComments(remoteComms.length >= localComms.length ? remoteComms : localComms);
        post.liked = myLikedPostIds.has(String(post.id)) || Boolean(interactions[post.id]?.liked);
        if (interactions[post.id]?.shares !== undefined) post.shares = interactions[post.id].shares;

        const isVideoPost = Boolean(
          post.isVideo ||
          post.hasCloudMedia ||
          (post.feedImage && typeof post.feedImage === 'string' && (post.feedImage.startsWith('indexeddb:') || post.feedImage.endsWith('.webm') || post.feedImage.endsWith('.mp4')))
        );

        if (isVideoPost) {
          post.isVideo = true;
          post.hasCloudMedia = true;
          const mediaId = (post.feedImage && typeof post.feedImage === 'string' && post.feedImage.startsWith('indexeddb:'))
            ? post.feedImage.split(':')[1]
            : post.id;
          let cachedBlob = blobCache.get(post.id) || (mediaId ? blobCache.get(mediaId) : null) || (post.feedImage ? blobCache.get(post.feedImage) : null);

          if (!post.originalFeedImage) {
            post.originalFeedImage = post.feedImage;
          }

          if (cachedBlob) {
            post.feedImage = URL.createObjectURL(cachedBlob);
          }
        }

        post.isMine = checkIsMyPost(post);
      }

      // 1. Synchronously set feedPosts immediately!
      setFeedPosts(processedPosts);

      // 2. Asynchronously resolve videos in background without blocking
      processedPosts.forEach(async (post: any) => {
        const isPlayable = typeof post.feedImage === 'string' && (
          post.feedImage.startsWith('blob:') ||
          post.feedImage.startsWith('http://') ||
          post.feedImage.startsWith('https://') ||
          post.feedImage.endsWith('.webm') ||
          post.feedImage.endsWith('.mp4')
        );

        if (post.isVideo && !isPlayable) {
          try {
            const playableUrl = await ensureVideoPlayable(post);
            if (playableUrl && playableUrl !== post.feedImage) {
              extractPosterFromVideo(playableUrl).then(p => {
                if (p) {
                  setFeedPosts(prev => prev.map(item => item.id === post.id ? { ...item, feedImage: playableUrl, poster: (!item.poster || item.poster.length < 500) ? p : item.poster } : item));
                } else {
                  setFeedPosts(prev => prev.map(p => p.id === post.id ? { ...p, feedImage: playableUrl } : p));
                }
              }).catch(() => {
                setFeedPosts(prev => prev.map(p => p.id === post.id ? { ...p, feedImage: playableUrl } : p));
              });
            }
          } catch (e) {
            console.error('Error resolving video for post:', post.id, e);
          }
        }
      });
    } catch (err) {
      console.error('Error in loadPostsWithMedia:', err);
      setFeedPosts(Array.isArray(postsToLoad) ? postsToLoad.filter(p => !getDeletedPostIds().has(String(p.id))) : []);
    }
  };

  const loadLocal = () => {
    const deletedIds = getDeletedPostIds();
    let localPosts: any[] = [];
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.SNAPS_POSTS) || localStorage.getItem(STORAGE_KEYS.FEED_POSTS);
      if (saved) localPosts = JSON.parse(saved);
      localPosts = localPosts.filter((p: any) => p && !deletedIds.has(String(p.id)) && !isMockDummyPost(p));
      try {
        localStorage.setItem(STORAGE_KEYS.SNAPS_POSTS, JSON.stringify(localPosts));
        localStorage.setItem(STORAGE_KEYS.FEED_POSTS, JSON.stringify(localPosts));
      } catch (e) { }
    } catch (e) {
      console.error('Failed to load local snaps posts:', e);
      localPosts = [];
    }

    loadPostsWithMedia(localPosts);
  };

  useEffect(() => {
    checkIsMyPostRef.current = checkIsMyPost;
    loadPostsWithMediaRef.current = loadPostsWithMedia;
    loadLocalRef.current = loadLocal;
  });

  const [newCommentText, setNewCommentText] = useState<{ [key: string]: string }>({});
  const [activeCommentPostId, setActiveCommentPostId] = useState<string | null>(null);
  const [modalCommentInput, setModalCommentInput] = useState('');
  const [modalCommentImage, setModalCommentImage] = useState<string | null>(null);
  const [replyingToComment, setReplyingToComment] = useState<{ id: number; author: string } | null>(null);
  const commentInputRef = useRef<HTMLInputElement>(null);
  const [isSubmittingComment, setIsSubmittingComment] = useState(false);
  const isSubmittingCommentRef = useRef(false);
  const activeCommentPost = feedPosts.find(p => String(p.id) === String(activeCommentPostId));
  const [draftText, setDraftText] = useState('');
  const [selectedPlatform, setSelectedPlatform] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [selectedDetailPost, setSelectedDetailPost] = useState<any | null>(null);

  useEffect(() => {
    if (selectedDetailPost && selectedDetailPost.isVideo) {
      if (!selectedDetailPost.feedImage || selectedDetailPost.feedImage.startsWith('indexeddb:')) {
        ensureVideoPlayable(selectedDetailPost).then(playable => {
          if (playable) {
            setSelectedDetailPost((prev: any) => prev ? { ...prev, feedImage: playable } : prev);
          }
        });
      }
    }
  }, [selectedDetailPost]);
  const [viewMode, setViewMode] = useState<'grid' | 'feed'>('feed');
  const [selectedFeedPostId, setSelectedFeedPostId] = useState<string | null>(null);
  const [activeFeedMenuId, setActiveFeedMenuId] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lastVisibleFeedPostIdRef = useRef<string | null>(null);

  // 팔로우한 사용자 목록 상태 (로컬 스토리지 연동)
  const [followedUsers, setFollowedUsers] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('WALWAL_FOLLOWED_USERS');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });

  const handleToggleFollow = (authorKey: string) => {
    if (!authorKey) return;
    try {
      const myPetsStr = localStorage.getItem('WALWAL_PETS');
      if (myPetsStr) {
        const pets = JSON.parse(myPetsStr);
        if (Array.isArray(pets) && pets.some((p: any) => p?.name && (p.name.trim() === authorKey.trim()))) {
          showToast(language === 'ko' ? '내 반려견은 팔로우할 수 없습니다.' : 'You cannot follow your own dog.');
          return;
        }
      }
    } catch (e) { }
    setFollowedUsers(prev => {
      const isFollowed = prev.includes(authorKey);
      const updated = isFollowed
        ? prev.filter(k => k !== authorKey)
        : [...prev, authorKey];
      try {
        localStorage.setItem('WALWAL_FOLLOWED_USERS', JSON.stringify(updated));
      } catch (e) {
        console.error('Failed to save followed users:', e);
      }
      showToast(
        isFollowed
          ? (language === 'ko' ? `'${authorKey}' 님을 언팔로우했습니다.` : language === 'ja' ? 'フォローを解除しました。' : 'Unfollowed.')
          : (language === 'ko' ? `'${authorKey}' 님을 팔로우했습니다!` : language === 'ja' ? 'フォローしました！' : 'Following!')
      );
      return updated;
    });
  };

  // 북마크 (게시물 저장) 상태
  const [bookmarkedPostIds, setBookmarkedPostIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('WALWAL_BOOKMARKED_POST_IDS');
      return saved ? JSON.parse(saved).map(String) : [];
    } catch (e) {
      return [];
    }
  });

  // 저장한 게시물 모아보기 필터 상태
  const [showBookmarkedOnly, setShowBookmarkedOnly] = useState(false);

  const handleToggleBookmark = (postId: any) => {
    const targetId = String(postId);
    setBookmarkedPostIds(prev => {
      const isBookmarked = prev.map(String).includes(targetId);
      const updated = isBookmarked ? prev.map(String).filter(id => id !== targetId) : [...prev.map(String), targetId];
      try {
        localStorage.setItem('WALWAL_BOOKMARKED_POST_IDS', JSON.stringify(updated));
        window.dispatchEvent(new CustomEvent('walwal_bookmarked_updated', { detail: updated.length }));
      } catch (e) { }
      showToast(
        isBookmarked
          ? (language === 'ko' ? '게시물 저장이 취소되었습니다.' : language === 'ja' ? '保存を取り消しました。' : 'Post unsaved.')
          : (language === 'ko' ? '게시물이 저장되었습니다! (설정 및 활동 > 내 활동에서 확인)' : language === 'ja' ? '投稿を保存しました！(設定とアクティビティで確認)' : 'Post saved! (Check in Settings & Activity)')
      );
      return updated;
    });
  };

  // 피드 탭 재클릭 시 최상단(최신 피드)으로 초기화 및 외부 저장된 게시물 보기 이벤트 수신
  useEffect(() => {
    const handleResetTop = () => {
      setSelectedFeedPostId(null);
      setShowBookmarkedOnly(false);
      setViewMode('feed');
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };
    const handleViewSaved = () => {
      setShowBookmarkedOnly(true);
      setViewMode('feed');
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };
    window.addEventListener('walwal_reset_snaps_top', handleResetTop);
    window.addEventListener('walwal_view_saved_snaps', handleViewSaved);
    return () => {
      window.removeEventListener('walwal_reset_snaps_top', handleResetTop);
      window.removeEventListener('walwal_view_saved_snaps', handleViewSaved);
    };
  }, []);

  // 피드 바텀시트 메뉴 바깥 영역 클릭 시 닫기
  useEffect(() => {
    if (!activeFeedMenuId) return;
    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.snaps-feed-dropdown-menu') && !target.closest('.snaps-feed-action-icon-btn')) {
        setActiveFeedMenuId(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
    };
  }, [activeFeedMenuId]);

  // 피드 모드로 진입하거나 특정 사진을 선택했을 때 해당 카드로 자동 스크롤
  useEffect(() => {
    if (viewMode === 'feed') {
      const scrollTarget = () => {
        if (selectedFeedPostId) {
          const targetEl = document.getElementById(`feed-post-${selectedFeedPostId}`);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            return;
          }
        }
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0;
        }
      };
      const raf = requestAnimationFrame(scrollTarget);
      const timer = setTimeout(scrollTarget, 60);
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
      };
    }
  }, [viewMode, selectedFeedPostId]);

  // 그리드 모드로 복귀 시: 피드에서 마지막으로 보던 위치로 스크롤하거나 최상단(최신 피드)으로 정렬
  useEffect(() => {
    if (viewMode === 'grid') {
      const targetId = lastVisibleFeedPostIdRef.current || selectedFeedPostId;
      const scrollGridTarget = () => {
        if (targetId) {
          const targetEl = document.getElementById(`album-post-${targetId}`);
          if (targetEl) {
            // 상위 2개(최신) 포스트인 경우 스크롤을 맨 위(0)로 깔끔하게 맞춤
            const isTopPost = feedPosts.slice(0, 2).some(p => String(p.id) === String(targetId));
            if (isTopPost && scrollContainerRef.current) {
              scrollContainerRef.current.scrollTop = 0;
            } else {
              targetEl.scrollIntoView({ behavior: 'auto', block: 'center' });
            }
            return;
          }
        }
        // 선택된 피드가 없거나 못 찾으면 최상단(최신 피드)으로 스크롤
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0;
        }
      };
      const raf = requestAnimationFrame(scrollGridTarget);
      const timer = setTimeout(scrollGridTarget, 60);
      return () => {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
      };
    }
  }, [viewMode, feedPosts, selectedFeedPostId]);

  // 피드 모드에서 스크롤 시 화면 상단/중앙에 위치한 카드 ID를 ref로 추적하여 리렌더링 및 스크롤 충돌 방지
  useEffect(() => {
    if (viewMode !== 'feed') return;
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;

    let ticking = false;
    const handleFeedScroll = () => {
      if (!ticking) {
        requestAnimationFrame(() => {
          const cards = scrollEl.querySelectorAll<HTMLElement>('.snaps-feed-card');
          if (cards.length === 0) {
            ticking = false;
            return;
          }
          const containerRect = scrollEl.getBoundingClientRect();
          const targetY = containerRect.top + 70;

          let bestId: string | null = null;
          let minDiff = Infinity;

          cards.forEach(card => {
            const rect = card.getBoundingClientRect();
            const diff = Math.abs(rect.top - targetY);
            if (diff < minDiff) {
              minDiff = diff;
              const id = card.id.replace('feed-post-', '');
              if (id) bestId = id;
            }
          });

          if (bestId) {
            lastVisibleFeedPostIdRef.current = bestId;
          }
          ticking = false;
        });
        ticking = true;
      }
    };

    scrollEl.addEventListener('scroll', handleFeedScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', handleFeedScroll);
  }, [viewMode]);

  // 마우스 휠 및 스크롤 시 부드럽고 자연스러운 모멘텀 스크롤(Smooth Momentum Scroll) 적용
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    let targetScrollTop = container.scrollTop;
    let currentScrollTop = container.scrollTop;
    let isAnimating = false;
    let rafId: number | null = null;

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;

      const target = e.target as HTMLElement | null;
      if (target && target.closest('textarea, input, select, .snaps-feed-dropdown-menu, .no-smooth-scroll')) {
        return;
      }

      const maxScroll = container.scrollHeight - container.clientHeight;
      if (maxScroll <= 0) return;

      if ((container.scrollTop <= 0 && e.deltaY < 0) || (container.scrollTop >= maxScroll && e.deltaY > 0)) {
        return;
      }

      e.preventDefault();

      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 33;
      else if (e.deltaMode === 2) delta *= container.clientHeight;

      targetScrollTop = Math.max(0, Math.min(maxScroll, targetScrollTop + delta));

      if (!isAnimating) {
        isAnimating = true;
        currentScrollTop = container.scrollTop;

        const animate = () => {
          const diff = targetScrollTop - currentScrollTop;
          if (Math.abs(diff) < 0.5) {
            container.scrollTop = targetScrollTop;
            currentScrollTop = targetScrollTop;
            isAnimating = false;
            rafId = null;
            return;
          }

          currentScrollTop += diff * 0.16;
          container.scrollTop = currentScrollTop;
          rafId = requestAnimationFrame(animate);
        };

        rafId = requestAnimationFrame(animate);
      }
    };

    container.addEventListener('wheel', onWheel, { passive: false });

    const onScroll = () => {
      if (!isAnimating) {
        currentScrollTop = container.scrollTop;
        targetScrollTop = container.scrollTop;
      }
    };
    container.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('scroll', onScroll);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);

  // 반려견 프로필 수정/추가 시 실시간 동기화
  useEffect(() => {
    const handlePetsUpdated = () => {
      setRawMyPets(readStoredPetsList());
    };
    window.addEventListener('walwal_pets_updated', handlePetsUpdated);
    window.addEventListener('storage', handlePetsUpdated);
    return () => {
      window.removeEventListener('walwal_pets_updated', handlePetsUpdated);
      window.removeEventListener('storage', handlePetsUpdated);
    };
  }, []);


  const [selectedCommentPetId, setSelectedCommentPetId] = useState<string>('');
  const currentUserDisplayName = auth.currentUser?.displayName || (auth.currentUser?.email ? auth.currentUser.email.split('@')[0] : '') || localStorage.getItem('walwal_user_nickname') || (language === 'ko' ? '익명 댕댕이' : 'Anonymous');
  const defaultUserPet = {
    id: 'default-user-pet',
    name: currentUserDisplayName,
    avatar: auth.currentUser?.photoURL || getDefaultDogAvatar()
  };
  const currentCommentPet = petOptions.find(p => p.id === selectedCommentPetId) || petOptions[0] || myDog || defaultUserPet;

  const [selectedPetIds, setSelectedPetIds] = useState<string[]>(() => [petOptions[0]?.id || 'dog-1']);
  const [activeMenuPostId, setActiveMenuPostId] = useState<string | null>(null);
  const [editingPost, setEditingPost] = useState<any | null>(null);
  const [editText, setEditText] = useState<string>('');
  const [editSelectedPetId, setEditSelectedPetId] = useState<string>('');
  const [profileModalDog, setProfileModalDog] = useState<any | null>(null);
  const [ownerNoteTarget, setOwnerNoteTarget] = useState<any | null>(null);
  const [reportTarget, setReportTarget] = useState<ReportModalTarget | null>(null);
  const [blockedVersion, setBlockedVersion] = useState(0);

  useEffect(() => {
    const handleBlockedUpdated = () => setBlockedVersion(v => v + 1);
    window.addEventListener('walwal_blocked_users_updated', handleBlockedUpdated);
    return () => window.removeEventListener('walwal_blocked_users_updated', handleBlockedUpdated);
  }, []);

  // 드롭다운 메뉴 열려있을 때 바깥 빈 공간 클릭/터치 시 닫기
  useEffect(() => {
    if (!activeMenuPostId) return;
    const handleGlobalClick = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.snaps-album-dropdown') && !target.closest('.snaps-album-more-btn')) {
        setActiveMenuPostId(null);
      }
    };
    const timer = setTimeout(() => {
      window.addEventListener('click', handleGlobalClick);
      window.addEventListener('touchstart', handleGlobalClick);
    }, 10);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('touchstart', handleGlobalClick);
    };
  }, [activeMenuPostId]);

  // 강아지 프로필 조회: 사용자가 저장한 WALWAL_PETS 데이터에서 직접 로드
  const findDogProfile = (dogName: string, fallbackAvatar?: string, post?: any) => {
    const cleanName = (dogName || '').trim();
    const isMine = post ? checkIsMyPost(post) : (
      petOptions.some(p => isSameDogName(p.name, cleanName)) ||
      (() => {
        try {
          const saved = localStorage.getItem('WALWAL_PETS');
          if (saved) return JSON.parse(saved).some((p: any) => isSameDogName(p.name, cleanName));
        } catch (e) { }
        return false;
      })()
    );

    // 1. 최우선: 사용자가 저장/수정한 실제 반려견 데이터 (localStorage 'WALWAL_PETS')
    try {
      const saved = localStorage.getItem('WALWAL_PETS');
      if (saved) {
        const pets = JSON.parse(saved);
        const found = pets.find((p: any) => isSameDogName(p.name, cleanName));
        if (found) {
          const mock = getMockDogs(language).find(m => isSameDogName(m.name, found.name));
          const dbAvatar = found.avatar || mock?.avatar || getDefaultDogAvatar(found.name || found.breed);
          return {
            id: found.id || mock?.id,
            name: found.name,
            breed: found.breed || mock?.breed || '반려견',
            age: found.age ? String(found.age).replace(/[^0-9]/g, '') : (mock?.age || '2'),
            gender: found.gender || mock?.gender || 'male',
            avatar: dbAvatar,
            personality: found.personality || found.tags || mock?.personality || ['#파워인싸', '#모든인간은내친구', '#간식감별사'],
            greeting: found.greeting || (mock as any)?.greeting || found.recentThought || mock?.recentThought || '산책하고싶어요',
            recentThought: post?.recentThought || found.recentThought || mock?.recentThought,
            isMyDog: true,
            ownerName: found.ownerName || mock?.ownerName || '견주'
          };
        }
      }
    } catch (e) { }

    // 2. 현재 상태의 petOptions
    const foundInOptions = petOptions.find(p => isSameDogName(p.name, cleanName));
    if (foundInOptions) {
      const mock = getMockDogs(language).find(m => isSameDogName(m.name, cleanName));
      return {
        id: foundInOptions.id || mock?.id,
        name: foundInOptions.name,
        breed: foundInOptions.breed || mock?.breed || '반려견',
        age: foundInOptions.age || mock?.age || '2',
        gender: foundInOptions.gender || mock?.gender || 'male',
        avatar: foundInOptions.avatar || getDefaultDogAvatar(foundInOptions.name || foundInOptions.breed),
        personality: foundInOptions.personality || mock?.personality || ['#파워인싸', '#모든인간은내친구', '#간식감별사'],
        greeting: (foundInOptions as any)?.greeting || (mock as any)?.greeting || (foundInOptions as any)?.recentThought || mock?.recentThought || '산책하고싶어요',
        recentThought: post?.recentThought || (foundInOptions as any)?.recentThought || mock?.recentThought,
        isMyDog: true,
        ownerName: foundInOptions.ownerName || mock?.ownerName || '견주'
      };
    }

    // 3. 전체 등록 강아지 캐시 (WALWAL_ALL_DOGS)
    try {
      const savedAll = localStorage.getItem('WALWAL_ALL_DOGS');
      if (savedAll) {
        const allDogs = JSON.parse(savedAll);
        if (Array.isArray(allDogs)) {
          const found = allDogs.find((p: any) => isSameDogName(p.name, cleanName));
          if (found) {
            return {
              id: found.id,
              name: found.name,
              breed: found.breed || '반려견',
              age: found.age ? String(found.age).replace(/[^0-9]/g, '') : '1',
              gender: found.gender || 'male',
              avatar: found.avatar || fallbackAvatar || getDefaultDogAvatar(cleanName),
              personality: Array.isArray(found.personality) && found.personality.length > 0 ? found.personality : ['#산책러버', '#댕댕이'],
              greeting: found.greeting || '안녕하세요! 함께 신나게 산책해요 🐶',
              recentThought: found.recentThought || post?.recentThought,
              isMyDog: isMine,
              ownerName: found.ownerName || '보호자'
            };
          }
        }
      }
    } catch (e) { }

    // 4. 목 데이터 (mockDogs.ts)
    const mockList = getMockDogs(language);
    const foundInMock = mockList.find(m => isSameDogName(m.name, cleanName));
    if (foundInMock) {
      return {
        id: foundInMock.id,
        name: foundInMock.name,
        breed: foundInMock.breed,
        age: foundInMock.age,
        gender: foundInMock.gender || 'male',
        avatar: foundInMock.avatar || getDefaultDogAvatar(foundInMock.name || foundInMock.breed),
        personality: foundInMock.personality || ['#파워인싸', '#모든인간은내친구', '#간식감별사'],
        greeting: (foundInMock as any).greeting || '안녕하세요! 함께 신나게 산책해요 🐶',
        recentThought: post?.recentThought || foundInMock.recentThought,
        isMyDog: isMine,
        ownerName: foundInMock.ownerName || post?.ownerName || '견주'
      };
    }

    // 5. 일반 강아지 폴백 (피드 post 데이터 기반)
    return {
      id: post?.id || `dog_${cleanName}`,
      name: cleanName || '반려견',
      breed: post?.breed || '말티즈',
      age: post?.age || '1',
      gender: post?.gender || 'female',
      avatar: fallbackAvatar || post?.avatar || getDefaultDogAvatar(cleanName),
      personality: post?.personality || ['#산책러버', '#댕댕이'],
      greeting: post?.greeting || '안녕하세요! 함께 신나게 산책해요 🐶',
      recentThought: post?.recentThought || post?.caption,
      isMyDog: isMine,
      ownerName: post?.ownerName || '견주'
    };
  };

  const handleOpenDogProfile = (dogName: string, fallbackAvatar?: string, post?: any) => {
    setProfileModalDog(findDogProfile(dogName, fallbackAvatar, post));
  };

  const renderAuthorProfile = (post: any) => {
    const postName = post.name || '';
    if (postName.includes('&')) {
      const parts = postName.split('&');
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {parts.map((part: string, index: number) => {
            const cleanName = part.trim();
            // 각 강아지 아바타는 DB에서 1:1로 직접 로드 (첫 번째 강아지 아바타로 덮어쓰기 방지)
            const dog = findDogProfile(cleanName, undefined, post);
            return (
              <React.Fragment key={index}>
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setProfileModalDog(dog);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    cursor: 'pointer',
                    padding: '3px',
                    transition: 'all 0.15s ease',
                  }}
                  title={`${dog.name} 프로필 보기`}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(255, 179, 32, 0.15)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(0, 0, 0, 0)')}
                >
                  <img
                    src={dog.avatar}
                    alt={dog.name}
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '50%',
                      objectFit: 'cover',
                      border: '1px solid #FF9E58',
                      boxShadow: '0 1px 4px rgba(0,0,0,0.1)'
                    }}
                  />
                  <span style={{ fontSize: '0.85rem', fontWeight: 600, color: '#1A202C' }}>
                    {dog.name}
                  </span>
                </div>
              </React.Fragment>
            );
          })}
        </div>
      );
    }

    // 단독견
    const singleDog = findDogProfile(postName, post.avatar, post);
    return (
      <div
        onClick={(e) => {
          e.stopPropagation();
          setProfileModalDog(singleDog);
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          cursor: 'pointer',
          padding: '2px 4px',
          borderRadius: '20px',
          transition: 'all 0.15s ease'
        }}
        title={`${singleDog.name} 프로필 보기`}
        onMouseEnter={(e) => (e.currentTarget.style.background = 'transparent')}
        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
      >
        <img
          src={singleDog.avatar}
          alt={singleDog.name}
          className="avatar-sm"
          style={{
            border: '1.5px solid #FF9E58',
            boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
          }}
        />
        <span style={{ fontSize: '.85rem', fontWeight: 600, color: '#1A202C' }}>
          {singleDog.name}
        </span>
      </div>
    );
  };

  const handleTogglePet = (petId: string) => {
    setSelectedPetIds(prev => {
      if (prev.includes(petId)) {
        if (prev.length === 1) return prev; // 최소 1마리 선택 유지
        return prev.filter(id => id !== petId);
      } else {
        return [...prev, petId];
      }
    });
  };

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage(prev => prev === msg ? null : prev);
    }, 2800);
  };

  const isVideo = Boolean(
    feedDraft?.isVideo ||
    (feedDraft?.image && (feedDraft.image.endsWith('.webm') || feedDraft.image.endsWith('.mp4') || feedDraft.image.includes('.webm') || feedDraft.image.includes('.mp4'))) ||
    (feedDraft?.image && typeof feedDraft.image === 'string' && feedDraft.image.startsWith('data:video')) ||
    (feedDraft?.image && feedDraft.image.startsWith('blob:') && blobCache.get(feedDraft.image)?.type.startsWith('video'))
  );

  const [isPostingDraft, setIsPostingDraft] = useState<boolean>(false);

  // 피드샷 이미지/비디오 회전 및 비율 자르기 편집 상태
  const [editRotation, setEditRotation] = useState<number>(0);
  const [editCropRatio, setEditCropRatio] = useState<'original' | '1:1' | '9:16' | '16:9'>('original');
  const [processedImage, setProcessedImage] = useState<string | null>(null);
  const baseOriginalImageRef = React.useRef<string | null>(null);
  const draftCropContainerRef = React.useRef<HTMLDivElement>(null);
  const [draftCropDim, setDraftCropDim] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useEffect(() => {
    if (!draftCropContainerRef.current) return;
    const updateDim = () => {
      if (draftCropContainerRef.current) {
        setDraftCropDim({
          w: draftCropContainerRef.current.clientWidth,
          h: draftCropContainerRef.current.clientHeight
        });
      }
    };
    updateDim();
    const ro = new ResizeObserver(updateDim);
    ro.observe(draftCropContainerRef.current);
    return () => ro.disconnect();
  }, [feedDraft?.image, editCropRatio, editRotation]);

  useEffect(() => {
    if (feedDraft?.image && feedDraft.image !== baseOriginalImageRef.current) {
      baseOriginalImageRef.current = feedDraft.image;
      setEditRotation(0);
      setEditCropRatio('original');
      setProcessedImage(null);
      setIsDraftVideoMuted(localStorage.getItem('WALWAL_PERM_MIC') === 'false');
    }
  }, [feedDraft?.image]);

  useEffect(() => {
    let isCancelled = false;
    if (!feedDraft?.image || isVideo || (editRotation === 0 && editCropRatio === 'original')) {
      Promise.resolve().then(() => {
        if (!isCancelled) setProcessedImage(null);
      });
      return () => {
        isCancelled = true;
      };
    }

    const sourceSrc = baseOriginalImageRef.current || feedDraft.image;
    const img = new Image();
    if (!sourceSrc.startsWith('data:') && !sourceSrc.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }

    const applyTransform = () => {
      if (isCancelled) return;
      try {
        const transformed = transformImage(img, editRotation, editCropRatio);
        if (!isCancelled && transformed) {
          setProcessedImage(transformed);
        }
      } catch (err) {
        console.warn('Image transform failed:', err);
      }
    };

    img.onload = applyTransform;
    img.onerror = (e) => console.warn('Transform img load error:', e);
    img.src = sourceSrc;

    if (img.complete && img.naturalWidth > 0) {
      applyTransform();
    }

    return () => {
      isCancelled = true;
    };
  }, [editRotation, editCropRatio, feedDraft?.image, isVideo]);

  const handleRotateLeft = () => {
    setEditRotation(prev => ((prev - 90) % 360 + 360) % 360);
  };

  const handleRotateRight = () => {
    setEditRotation(prev => (prev + 90) % 360);
  };

  const handleSetCropRatio = (ratio: 'original' | '1:1' | '9:16' | '16:9') => {
    setEditCropRatio(ratio);
  };

  const handleResetEdit = () => {
    setEditRotation(0);
    setEditCropRatio('original');
    setProcessedImage(null);
  };

  const displayImage = processedImage || feedDraft?.image || '';

  const isMobileDevice = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  // 실제 Blob MIME 타입 기준 확장자 (동영상을 .png로 저장/공유하던 버그 방지)
  const getMediaExt = (src: string, cacheKey?: string, videoHint?: boolean): string => {
    const blob = (cacheKey ? blobCache.get(cacheKey) : undefined) || blobCache.get(src);
    const type = blob?.type || '';
    if (type.includes('mp4')) return 'mp4';
    if (type.includes('webm')) return 'webm';
    if (type.includes('png')) return 'png';
    if (type.startsWith('image')) return 'jpg';
    return videoHint ? 'mp4' : 'jpg';
  };

  // 모바일: OS 공유 시트로 파일 전달 → 사용자가 Instagram/TikTok/YouTube 앱 선택. 처리되면 true
  const shareFileViaSheet = async (src: string | undefined, text: string, cacheKey?: string): Promise<boolean> => {
    const targetSrc = src || displayImage;
    if (!targetSrc || !navigator.canShare) return false;
    try {
      let blob = (cacheKey ? blobCache.get(cacheKey) : undefined) || blobCache.get(targetSrc);
      if (!blob) blob = await (await fetch(targetSrc)).blob();
      const type = blob.type || 'image/jpeg';
      const file = new File([blob], `walwal_${Date.now()}.${getMediaExt(targetSrc, cacheKey)}`, { type });
      if (!navigator.canShare({ files: [file] })) return false;
      await navigator.share({ files: [file], title: 'WalWal', text });
      return true;
    } catch (e) {
      // 사용자가 공유 시트를 닫은 경우는 처리 완료로 간주
      return (e as any)?.name === 'AbortError';
    }
  };

  const downloadDraftMedia = async (suffix: string): Promise<string> => {
    let targetSrc = displayImage || feedDraft?.image;
    if (!targetSrc) return '';

    if (isVideo && (editRotation !== 0 || editCropRatio !== 'original' || isDraftVideoMuted) && feedDraft?.image) {
      try {
        const tr = await rotateAndCropVideoBlob(
          feedDraft.image,
          blobCache.get(feedDraft.image) || null,
          editRotation,
          editCropRatio,
          isDraftVideoMuted
        );
        if (tr.videoBlob) {
          const rotatedUrl = URL.createObjectURL(tr.videoBlob);
          blobCache.set(rotatedUrl, tr.videoBlob);
          targetSrc = rotatedUrl;
        }
      } catch (e) {
        console.warn('Download video rotation transcode failed:', e);
      }
    }

    const link = document.createElement('a');
    link.href = targetSrc;
    link.download = `walwal_feed_${suffix}.${getMediaExt(targetSrc, undefined, isVideo)}`;
    link.click();
    return targetSrc;
  };

  const handleShareInstagram = async () => {
    setSelectedPlatform('instagram');
    const thought = feedDraft?.thought || '';
    const caption = language === 'ko'
      ? `"${thought}"\n\n#WalWal #왈왈 #반려견통역 #멍스타그램 #댕댕이`
      : language === 'ja'
        ? `"${thought}"\n\n#WalWal #犬のきもち #愛犬 #ワンコ`
        : `"${thought}"\n\n#WalWal #DogTranslator #Dogstagram #Puppy`;

    const targetSrc = displayImage || feedDraft?.image;
    if (isMobileDevice && await shareFileViaSheet(targetSrc, caption)) return;

    // 팝업 차단 방지: await 전에 즉시 열기
    window.open('https://www.instagram.com/', '_blank');
    await downloadDraftMedia('instagram');
    try { await navigator.clipboard.writeText(caption); } catch (e) { }
    showToast(language === 'ko' ? '파일 다운로드·태그 복사 완료! Instagram에서 [+] 눌러 등록하세요.' : language === 'ja' ? 'ダウンロード・タグコピー完了！Instagramで[+]を押して投稿してください。' : 'Downloaded & tags copied! Tap [+] on Instagram to post.');
  };

  const handleShareTikTok = async () => {
    setSelectedPlatform('tiktok');
    const thought = feedDraft?.thought || '';
    const caption = language === 'ko'
      ? `"${thought}" #WalWal #반려견통역 #강아지속마음 #댕댕이 #fyp`
      : language === 'ja'
        ? `"${thought}" #WalWal #犬のきもち #愛犬 #ワンコ #fyp`
        : `"${thought}" #WalWal #DogTranslator #Puppy #fyp`;

    const targetSrc = displayImage || feedDraft?.image;
    if (isMobileDevice && await shareFileViaSheet(targetSrc, caption)) return;

    window.open('https://www.tiktok.com/upload', '_blank');
    await downloadDraftMedia('tiktok');
    try { await navigator.clipboard.writeText(caption); } catch (e) { }
    showToast(language === 'ko' ? '파일 다운로드·태그 복사 완료! TikTok 업로드 화면에서 파일을 선택하세요.' : language === 'ja' ? 'ダウンロード・タグコピー完了！TikTokの投稿画面でファイルを選択してください。' : 'Downloaded & tags copied! Select the file on TikTok upload.');
  };

  const handleShareYouTube = async () => {
    setSelectedPlatform('youtube');
    const dogName = feedDraft?.dog?.name || (language === 'ko' ? '댕댕이' : language === 'ja' ? 'わんちゃん' : 'Dog');
    const thought = feedDraft?.thought || '';
    const title = language === 'ko'
      ? `[WalWal AI] ${dogName} 속마음 통역 #Shorts`
      : language === 'ja'
        ? `[WalWal AI] ${dogName}のきもち通訳 #Shorts`
        : `[WalWal AI] ${dogName} Thoughts #Shorts`;
    const desc = language === 'ko'
      ? `"${thought}"\n\nWalWal AI 반려견 실시간 통역기\n#Shorts #WalWal #반려견통역`
      : language === 'ja'
        ? `"${thought}"\n\nWalWal AI 愛犬リアルタイム通訳\n#Shorts #WalWal #犬のきもち`
        : `"${thought}"\n\nWalWal AI Real-time Dog Translator\n#Shorts #WalWal #DogTranslator`;

    const targetSrc = displayImage || feedDraft?.image;
    if (isMobileDevice && await shareFileViaSheet(targetSrc, `${title}\n\n${desc}`)) return;

    window.open('https://www.youtube.com/upload', '_blank');
    await downloadDraftMedia('shorts');
    try { await navigator.clipboard.writeText(`${title}\n\n${desc}`); } catch (e) { }
    showToast(language === 'ko' ? '파일 다운로드·제목 복사 완료! YouTube 업로드 화면에서 파일을 선택하세요.' : language === 'ja' ? 'ダウンロード・タイトルコピー完了！YouTubeの投稿画面でファイルを選択してください。' : 'Downloaded & title copied! Select the file on YouTube upload.');
  };

  const handleDownloadOnly = async () => {
    setSelectedPlatform('download');
    showToast(language === 'ko' ? '파일 다운로드 중...' : language === 'ja' ? 'ファイルをダウンロード中...' : 'Downloading file...');

    await downloadDraftMedia(Date.now().toString());

    confetti({ particleCount: 50, spread: 60, origin: { y: 0.6 } });
    showToast((t.snaps || t.studio)?.downloadComplete || t.share?.downloadComplete || (language === 'ko' ? '파일이 다운로드되었습니다! 🎉' : language === 'ja' ? 'ダウンロードが完了しました！🎉' : 'File downloaded successfully! 🎉'));
  };

  const handleShareMore = async () => {
    setSelectedPlatform('more');
    showToast(language === 'ko' ? '공유 기능을 준비 중...' : language === 'ja' ? '共有機能を準備中...' : 'Preparing share...');
    const thought = feedDraft?.thought || '';
    const targetSrc = displayImage || feedDraft?.image;

    try {
      if (targetSrc) {
        const res = await fetch(targetSrc);
        const blob = await res.blob();
        const file = new File([blob], `walwal_feed_${Date.now()}.${isVideo ? 'webm' : 'jpg'}`, { type: isVideo ? 'video/webm' : 'image/jpeg' });

        if (navigator.share) {
          await navigator.share({
            title: 'WalWal Feed Post',
            text: `"${thought}"\n\n#WalWal`,
            files: [file]
          });
          showToast(language === 'ko' ? '공유 메뉴가 열렸습니다.' : language === 'ja' ? '共有メニューが開きました。' : 'Share menu opened.');
        } else {
          showToast(language === 'ko' ? '현재 브라우저에서는 파일 공유를 지원하지 않습니다.' : language === 'ja' ? '現在のブラウザではファイル共有に対応していません。' : 'File sharing is not supported on this browser.');
        }
      }
    } catch (e) {
      showToast(language === 'ko' ? '공유가 취소되었습니다.' : language === 'ja' ? '共有がキャンセルされました。' : 'Share cancelled.');
    }
  };

  // When feedDraft changes, initialize the text
  React.useEffect(() => {
    if (!feedDraft) return;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      setDraftText(stripQuotes(feedDraft.thought));
      if (feedDraft.dog && feedDraft.dog.id) {
        const found = petOptions.find(o => o.id === feedDraft.dog.id || o.name === feedDraft.dog.name);
        if (found) setSelectedPetIds([found.id]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [feedDraft, petOptions]);

  const handlePostFeedDraft = async () => {
    if (!feedDraft || isPostingDraft) return;
    setIsPostingDraft(true);

    if (!petOptions || petOptions.length === 0) {
      alert(language === 'ko'
        ? '등록된 내 반려견이 없습니다.\n마이펫 탭에서 먼저 반려견을 등록해 주세요!'
        : 'No registered pet found. Please register your pet in My Pet first!');
      handleClearFeedDraft();
      window.dispatchEvent(new CustomEvent('walwal_switch_tab', { detail: 'profile' }));
      return;
    }

    try {
      const validation = validateUserContent(draftText);
      if (!validation.isValid) {
        alert(validation.message);
        return;
      }

      confetti({ particleCount: 30, spread: 50, origin: { y: 0.6 } });

      // Robust pet fallback resolution - NEVER fallback to mock Bori!
      const fallbackDog = (petOptions && petOptions.length > 0 ? petOptions[0] : null) || feedDraft.dog;
      const selectedPets = (petOptions || []).filter(o => selectedPetIds.includes(o.id));
      const activePets = selectedPets.length > 0 ? selectedPets : [fallbackDog];
      const firstPet = activePets[0] || fallbackDog;

      const combinedName = activePets.map(p => p?.name).filter(Boolean).join(' & ') || fallbackDog.name || '우리 댕댕이';
      const combinedBreed = activePets.map(p => p?.breed).filter(Boolean).join(' · ') || fallbackDog.breed || '믹스견';
      const combinedAge = activePets.map(p => p?.age ? String(p.age) : '1').join(', ');
      const ageSuffix = t.profile?.dogAgeSuffix || (language === 'ko' ? '살' : language === 'ja' ? '歳' : ' yrs');
      const combinedSubInfo = activePets.length > 1
        ? activePets.map(p => `${p?.breed || '반려견'} ${p?.age || '1'}${ageSuffix}`).join(', ')
        : `${firstPet?.breed || '반려견'} · ${firstPet?.age || '1'}${ageSuffix} · ${(firstPet?.gender === 'female' ? (t.common?.genderShortFemale || '여') : (t.common?.genderShortMale || '남'))}`;
      const combinedOwnerName = activePets.length > 1 ? `${activePets.map(p => p?.name || '댕댕이').join('&')} 엄마` : (firstPet?.ownerName || `${firstPet?.name || '댕댕이'} 집사`);
      const combinedPersonality = activePets.length > 1
        ? (language === 'ko' ? ['#다둥이네', '#절친케미', '#우당탕탕'] : language === 'ja' ? ['#多頭飼い', '#仲良し', '#わちゃわちゃ'] : ['#Duo', '#BestFriends', '#Playful'])
        : (firstPet?.personality || ['#댕댕이']);

      const postId = `post_${Date.now()}`;
      const isPostVideo = Boolean(
        feedDraft.isVideo ||
        isVideo ||
        (feedDraft.image && (feedDraft.image.endsWith('.webm') || feedDraft.image.endsWith('.mp4') || feedDraft.image.includes('.webm') || feedDraft.image.includes('.mp4'))) ||
        (feedDraft.image && typeof feedDraft.image === 'string' && feedDraft.image.startsWith('data:video')) ||
        (feedDraft.image && feedDraft.image.startsWith('blob:') && blobCache.get(feedDraft.image)?.type.startsWith('video'))
      );

      // 1. 비디오 및 포스터 추출 / 물리적 회전 변환
      let posterDataUrl = feedDraft.poster || '';
      let videoBlob: Blob | null = null;
      let effectiveRotation = editRotation || 0;

      if (isPostVideo && feedDraft.image) {
        if (blobCache.has(feedDraft.image)) {
          videoBlob = blobCache.get(feedDraft.image) || null;
        } else if (feedDraft.image.startsWith('blob:') || feedDraft.image.startsWith('data:')) {
          try {
            const res = await fetch(feedDraft.image);
            videoBlob = await res.blob();
          } catch (e) {
            console.warn('Fetch video blob failed:', e);
          }
        }

        // 1) 포스터가 없으면 비디오로부터 첫 프레임 추출
        if (!posterDataUrl && feedDraft.image) {
          try {
            const ext = await extractPosterFromVideo(feedDraft.image);
            if (ext) posterDataUrl = ext;
          } catch (e) {
            console.warn('Poster extraction failed:', e);
          }
        }

        // 2) 회전 또는 크롭이 적용된 경우 포스터 이미지 회전 변환
        if (posterDataUrl && (editRotation !== 0 || editCropRatio !== 'original')) {
          try {
            const pImg = new Image();
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1000);
              pImg.onload = () => { clearTimeout(timer); resolve(); };
              pImg.onerror = () => { clearTimeout(timer); resolve(); };
              pImg.src = posterDataUrl;
              if (pImg.complete && pImg.naturalWidth > 0) { clearTimeout(timer); resolve(); }
            });
            if (pImg.naturalWidth > 0) {
              posterDataUrl = transformImage(pImg, editRotation, editCropRatio);
            }
          } catch (err) {
            console.warn('Transform video poster error:', err);
          }
        }
      }

      let finalImage = processedImage || displayImage || feedDraft.image;
      if (!isPostVideo && (editRotation !== 0 || editCropRatio !== 'original') && feedDraft.image) {
        const sourceSrc = baseOriginalImageRef.current || feedDraft.image;
        try {
          const transformed = await new Promise<string>((resolve) => {
            const img = new Image();
            const timer = setTimeout(() => resolve(sourceSrc), 1000);
            if (!sourceSrc.startsWith('data:') && !sourceSrc.startsWith('blob:')) {
              img.crossOrigin = 'anonymous';
            }
            img.onload = () => {
              clearTimeout(timer);
              try {
                resolve(transformImage(img, editRotation, editCropRatio));
              } catch (e) {
                resolve(sourceSrc);
              }
            };
            img.onerror = () => {
              clearTimeout(timer);
              resolve(sourceSrc);
            };
            img.src = sourceSrc;
            if (img.complete && img.naturalWidth > 0) {
              clearTimeout(timer);
              try {
                resolve(transformImage(img, editRotation, editCropRatio));
              } catch (e) {
                resolve(sourceSrc);
              }
            }
          });
          if (transformed) {
            finalImage = transformed;
          }
        } catch (err) {
          console.warn('Transform fallback error:', err);
        }
      }

      if (!isPostVideo) {
        posterDataUrl = finalImage || firstPet?.avatar || getDefaultDogAvatar();
      } else if (!posterDataUrl) {
        posterDataUrl = finalImage || firstPet?.avatar || getDefaultDogAvatar();
      }

      const compressedPoster = await compressImageForFirestore(posterDataUrl).catch(() => posterDataUrl);

      const shouldMuteVideo = isPostVideo && Boolean(isDraftVideoMuted);

      // Save media to IndexedDB & background upload (non-blocking)
      if (isPostVideo && videoBlob) {
        blobCache.set(postId, videoBlob);
        blobCache.set(`indexeddb:${postId}`, videoBlob);
        if (shouldMuteVideo && feedDraft.image) {
          rotateAndCropVideoBlob(feedDraft.image, videoBlob, 0, 'original', true)
            .then(tr => {
              const finalBlob = tr.videoBlob || videoBlob!;
              blobCache.set(postId, finalBlob);
              blobCache.set(`indexeddb:${postId}`, finalBlob);
              saveMedia(postId, finalBlob).catch(console.warn);
              uploadVideoToCloud(postId, finalBlob).catch(console.warn);
            })
            .catch(() => {
              saveMedia(postId, videoBlob!).catch(console.warn);
              uploadVideoToCloud(postId, videoBlob!).catch(console.warn);
            });
        } else {
          saveMedia(postId, videoBlob).catch(console.warn);
          uploadVideoToCloud(postId, videoBlob).catch(console.warn);
        }
      } else if (finalImage) {
        try {
          if (finalImage.startsWith('blob:') && blobCache.has(finalImage)) {
            const b = blobCache.get(finalImage);
            if (b) saveMedia(postId, b).catch(console.warn);
          } else if (finalImage.startsWith('data:') || finalImage.startsWith('blob:')) {
            fetch(finalImage).then(r => r.blob()).then(b => {
              if (b) saveMedia(postId, b).catch(console.warn);
            }).catch(console.warn);
          }
        } catch (err) {
          console.error('Failed to save media to IndexedDB:', err);
        }
      }

      const currentUserId = auth.currentUser?.uid || localStorage.getItem('walwal_user_id') || 'guest_user';
      const currentUserEmail = (auth.currentUser?.email || localStorage.getItem('WALWAL_USER_EMAIL') || localStorage.getItem('walwal_user_email') || '').toLowerCase().trim();

      const immediatePlayableMedia = isPostVideo
        ? (feedDraft.image || (videoBlob ? URL.createObjectURL(videoBlob) : compressedPoster))
        : (finalImage || compressedPoster);

      const postThought = stripQuotes(draftText || feedDraft.thought) || '오늘 하루도 행복해! 멍멍!';

      const newPost = {
        ...(feedDraft.dog || {}),
        id: postId,
        userId: currentUserId,
        userEmail: currentUserEmail,
        name: combinedName,
        breed: combinedBreed,
        age: combinedAge,
        subInfo: combinedSubInfo,
        gender: firstPet?.gender || 'male',
        ownerName: combinedOwnerName,
        avatar: firstPet?.avatar || getDefaultDogAvatar(),
        personality: combinedPersonality,
        recentThought: postThought,
        feedImage: immediatePlayableMedia,
        poster: compressedPoster || firstPet?.avatar || getDefaultDogAvatar(),
        likes: 0,
        liked: false,
        comments: [],
        showComments: false,
        shares: 0,
        isVideo: isPostVideo,
        isAudioMuted: shouldMuteVideo,
        hasCloudMedia: isPostVideo,
        rotation: isPostVideo ? effectiveRotation : 0,
        cropRatio: editCropRatio || 'original',
        isMine: true,
        createdAt: new Date().toISOString(),
        clientCreatedAt: new Date().toISOString()
      };

      const storagePost = {
        ...newPost,
        feedImage: isPostVideo ? `indexeddb:${postId}` : compressedPoster
      };

      // 4. Save to localStorage immediately!
      try {
        const saved = localStorage.getItem(STORAGE_KEYS.SNAPS_POSTS) || localStorage.getItem(STORAGE_KEYS.FEED_POSTS);
        const posts = saved ? JSON.parse(saved) : [];
        posts.unshift(storagePost);
        localStorage.setItem(STORAGE_KEYS.SNAPS_POSTS, JSON.stringify(posts));
        localStorage.setItem(STORAGE_KEYS.FEED_POSTS, JSON.stringify(posts));

        // 내 게시물 ID 목록에 등록
        const savedMyIds = JSON.parse(localStorage.getItem(STORAGE_KEYS.MY_POST_IDS) || '[]');
        if (!savedMyIds.includes(postId)) {
          savedMyIds.push(postId);
          localStorage.setItem(STORAGE_KEYS.MY_POST_IDS, JSON.stringify(savedMyIds));
        }
      } catch (e) {
        console.error('Failed to save to localStorage:', e);
      }

      try {
        const savedDeleted = localStorage.getItem(STORAGE_KEYS.DELETED_POST_IDS);
        if (savedDeleted) {
          const ids = JSON.parse(savedDeleted).filter((id: string) => id !== postId);
          localStorage.setItem(STORAGE_KEYS.DELETED_POST_IDS, JSON.stringify(ids));
        }
      } catch (e) { }

      // 5. Update UI state IMMEDIATELY!
      setFeedPosts(prev => [newPost, ...prev.filter(p => p.id !== postId)]);

      // 6. Close draft modal & show success toast
      showToast(language === 'ko' ? `${combinedName} 피드샷에 저장되었습니다!` : language === 'ja' ? `${combinedName} スナップに保存されました！` : `Saved as ${combinedName}!`);
      handleClearFeedDraft();
      window.dispatchEvent(new Event('walwal_snaps_updated'));

      // 7. Background Firestore DB save
      try {
        addPendingPostId(postId);
        const sanitizedPost = cleanForFirestore({
          ...storagePost,
          createdAt: null
        });
        delete sanitizedPost.createdAt;

        setDoc(doc(db, COLLECTIONS.POSTS, postId), {
          ...sanitizedPost,
          createdAt: serverTimestamp()
        }).then(() => {
          removePendingPostId(postId);
        }).catch(dbErr => {
          console.warn('Firestore setDoc background error:', dbErr);
        });
      } catch (dbErr) {
        console.error('Failed to prepare post for Firestore:', dbErr);
      }
    } catch (criticalErr) {
      console.error('Critical error in handlePostFeedDraft:', criticalErr);
      alert(language === 'ko' ? '피드 등록 중 오류가 발생했습니다. 다시 시도해 주세요.' : 'An error occurred while posting. Please try again.');
    } finally {
      setIsPostingDraft(false);
    }
  };

  const handleDeletePost = async (id: any) => {
    if (!id) return;
    const targetPost = feedPosts.find(p => String(p.id) === String(id));
    if (targetPost && !checkIsMyPost(targetPost)) {
      alert(language === 'ko' ? '본인이 작성한 게시물만 삭제할 수 있습니다.' : 'You can only delete your own posts.');
      return;
    }
    const targetId = String(id);

    // 1. Blacklist ID so it can never be loaded from Firestore or mock data
    addDeletedPostId(targetId);
    removePendingPostId(targetId);
    setActiveMenuPostId(null);
    setActiveFeedMenuId(null);

    // 2. Remove immediately from screen state
    setFeedPosts(prev => prev.filter(p => String(p.id) !== targetId));
    if (selectedDetailPost && String(selectedDetailPost.id) === targetId) {
      setSelectedDetailPost(null);
    }
    if (activeCommentPostId && String(activeCommentPostId) === targetId) {
      setActiveCommentPostId(null);
    }

    // 3. Immediately remove from localStorage before any async operations
    try {
      const savedSnaps = localStorage.getItem(STORAGE_KEYS.SNAPS_POSTS);
      if (savedSnaps) {
        const posts = JSON.parse(savedSnaps).filter((p: any) => p && String(p.id) !== targetId);
        localStorage.setItem(STORAGE_KEYS.SNAPS_POSTS, JSON.stringify(posts));
      }
      const savedFeed = localStorage.getItem(STORAGE_KEYS.FEED_POSTS);
      if (savedFeed) {
        const posts = JSON.parse(savedFeed).filter((p: any) => p && String(p.id) !== targetId);
        localStorage.setItem(STORAGE_KEYS.FEED_POSTS, JSON.stringify(posts));
      }
      const interactions = getStoredInteractions();
      if (interactions[targetId]) {
        delete interactions[targetId];
        localStorage.setItem('WALWAL_FEED_INTERACTIONS', JSON.stringify(interactions));
      }
    } catch (e) {
      console.error('Failed to update localStorage on delete:', e);
    }

    // 4. Delete document in Firestore
    try {
      await deleteFeedPost(targetId);
    } catch (e) {
      console.error('Firestore delete error:', e);
      alert(language === 'ko' ? '서버에서 게시물을 삭제하는 중 네트워크 오류가 발생했습니다.' : 'Failed to delete post from server.');
    }

    // 5. Delete from IndexedDB media cache
    try {
      await deleteMedia(targetId);
    } catch (e) {
      console.warn('IndexedDB delete error:', e);
    }

    // 6. Notify other listeners
    window.dispatchEvent(new Event('walwal_snaps_updated'));

    showToast(t.snaps?.deleteSuccess || t.feed?.deleteSuccess || (language === 'ko' ? '피드가 삭제되었습니다.' : language === 'ja' ? 'スナップが削除されました。🗑️' : 'Snap deleted.'));
  };

  const handleSaveEditPost = () => {
    if (!editingPost) return;

    const validation = validateUserContent(editText);
    if (!validation.isValid) {
      alert(validation.message);
      return;
    }

    const selectedPet = petOptions.find(p => p.id === editSelectedPetId) || petOptions[0];
    const updatedFields: any = {
      recentThought: editText
    };
    if (selectedPet) {
      updatedFields.name = selectedPet.name;
      updatedFields.avatar = selectedPet.avatar;
      updatedFields.breed = selectedPet.breed;
      updatedFields.gender = selectedPet.gender || 'male';
      updatedFields.ownerName = selectedPet.ownerName || selectedPet.name;
      updatedFields.petId = selectedPet.id;
    }

    setFeedPosts(prev => {
      const updated = prev.map(p => {
        if (p.id === editingPost.id) {
          return {
            ...p,
            ...updatedFields
          };
        }
        return p;
      });
      try {
        const userPosts = updated.filter(p => !p.id.toString().startsWith('dog-')).map(p => ({
          ...p,
          feedImage: p.originalFeedImage || p.feedImage,
          originalFeedImage: undefined
        }));
        saveAndSyncUserPosts(userPosts);
        updateFeedPost(editingPost.id, updatedFields).catch(console.error);
        setDoc(doc(db, COLLECTIONS.POSTS, String(editingPost.id)), cleanForFirestore(updatedFields), { merge: true }).catch(console.error);
      } catch (e) {
        console.error('Failed to update localStorage on edit:', e);
      }
      return updated;
    });
    setEditingPost(null);
    showToast(t.snaps?.saveSuccess || t.feed?.saveSuccess || (language === 'ko' ? '피드샷이 수정되었습니다!' : language === 'ja' ? 'スナップが修正されました！✨' : 'Snap updated!'));
  };

  const handleShareFeed = async (id: string) => {
    const targetId = String(id);
    const postToShare = feedPosts.find(p => String(p.id) === targetId);
    if (!postToShare) return;

    const newShares = (postToShare.shares || 0) + 1;

    setFeedPosts(prev => prev.map(p => {
      if (String(p.id) === targetId) {
        return { ...p, shares: newShares };
      }
      return p;
    }));

    saveFeedInteraction(targetId, { shares: newShares });

    // Sync shares to Firestore
    try {
      await setDoc(doc(db, COLLECTIONS.POSTS, targetId), {
        shares: newShares
      }, { merge: true });
    } catch (e) {
      console.warn('Failed to update shares in Firestore:', e);
    }

    try {
      if (navigator.share) {
        await navigator.share({
          title: `WalWal - ${postToShare.name}의 속마음`,
          text: `"${postToShare.recentThought}"\n우리 댕댕이 무슨 생각하는지 궁금하다면? WalWal 앱에서 확인해보세요!`,
          url: window.location.href,
        });
      } else {
        await navigator.clipboard.writeText(`"${postToShare.recentThought}"\n- ${postToShare.name}의 속마음 (WalWal에서 확인하기)`);
        showToast(language === 'ko' ? '링크가 클립보드에 복사되었습니다!' : 'Link copied to clipboard!');
      }
    } catch (error) {
      console.log('Share canceled or failed:', error);
    }
  };


  const sharePostTo = async (post: any, uploadUrl: string, doneMsg: string) => {
    const caption = `"${stripQuotes(post.recentThought)}"\n\n#WalWal`;
    if (isMobileDevice && await shareFileViaSheet(post.feedImage, caption, post.id)) return;

    // 팝업 차단 방지: await 전에 즉시 열기
    window.open(uploadUrl, '_blank');
    await handlePostDownload(post);
    try { await navigator.clipboard.writeText(caption); } catch (e) { }
    showToast(doneMsg);
  };

  const handlePostShareInstagram = (post: any) => sharePostTo(post, 'https://www.instagram.com/',
    language === 'ko' ? '파일 다운로드·태그 복사 완료! Instagram에서 [+] 눌러 등록하세요.' : language === 'ja' ? 'ダウンロード・タグコピー完了！Instagramで[+]を押して投稿してください。' : 'Downloaded & tags copied! Tap [+] on Instagram to post.');

  const handlePostShareTikTok = (post: any) => sharePostTo(post, 'https://www.tiktok.com/upload',
    language === 'ko' ? '파일 다운로드·태그 복사 완료! TikTok 업로드 화면에서 파일을 선택하세요.' : language === 'ja' ? 'ダウンロード・タグコピー完了！TikTokの投稿画面でファイルを選択してください。' : 'Downloaded & tags copied! Select the file on TikTok upload.');

  const handlePostShareYouTube = (post: any) => sharePostTo(post, 'https://www.youtube.com/upload',
    language === 'ko' ? '파일 다운로드·태그 복사 완료! YouTube 업로드 화면에서 파일을 선택하세요.' : language === 'ja' ? 'ダウンロード・タイトルコピー完了！YouTubeの投稿画面でファイルを選択してください。' : 'Downloaded & tags copied! Select the file on YouTube upload.');

  const handleCopyPostLink = async (post: any) => {
    const shareUrl = `${window.location.origin}${window.location.pathname}?tab=snaps#feed-${post.id}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = shareUrl;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      showToast(language === 'ko' ? '링크가 클립보드에 복사되었습니다!' : language === 'ja' ? '링크가 복사되었습니다！' : 'Link copied to clipboard!');
    } catch (e) {
      showToast(language === 'ko' ? '링크 복사 실패' : language === 'ja' ? '링크 복사 실패' : 'Failed to copy link');
    }
  };

  const handlePostShareWhatsApp = (post: any) => {
    const thoughtText = post.recentThought ? `"${stripQuotes(post.recentThought)}"\n` : '';
    const shareUrl = `${window.location.origin}${window.location.pathname}?tab=snaps#feed-${post.id}`;
    const dogTitle = post.name || (language === 'ko' ? '강아지' : language === 'ja' ? 'わんちゃん' : 'Dog');
    const sharePrefix = language === 'ko'
      ? `우리 댕댕이 ${dogTitle}의 피드샷 🐶\n`
      : language === 'ja'
        ? `『${dogTitle}』의 피드샷 🐶\n`
        : `Our cute dog ${dogTitle}'s snap 🐶\n`;
    const shareText = encodeURIComponent(`${thoughtText}${sharePrefix}${shareUrl}`);
    window.open(`https://api.whatsapp.com/send?text=${shareText}`, '_blank');
  };

  const handlePostShareMessage = (post: any) => {
    const thoughtText = post.recentThought ? `"${stripQuotes(post.recentThought)}"\n` : '';
    const shareUrl = `${window.location.origin}${window.location.pathname}?tab=snaps#feed-${post.id}`;
    const dogTitle = post.name || (language === 'ko' ? '강아지' : language === 'ja' ? 'わんちゃん' : 'Dog');
    const sharePrefix = language === 'ko'
      ? `우리 댕댕이 ${dogTitle}의 피드샷 🐶\n`
      : language === 'ja'
        ? `『${dogTitle}』의 피드샷 🐶\n`
        : `Our cute dog ${dogTitle}'s snap 🐶\n`;
    const shareText = encodeURIComponent(`${thoughtText}${sharePrefix}${shareUrl}`);
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const smsUrl = isIOS ? `sms:&body=${shareText}` : `sms:?body=${shareText}`;
    window.location.href = smsUrl;
  };

  const handlePostDownload = async (post: any) => {
    showToast(language === 'ko' ? '파일 다운로드 중...' : language === 'ja' ? '파일 다운로드 중...' : 'Downloading file...');
    try {
      if (post.feedImage) {
        const link = document.createElement('a');
        link.href = post.feedImage;
        link.download = `walwal_${post.id || Date.now()}.${getMediaExt(post.feedImage, post.id, post.isVideo)}`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        confetti({ particleCount: 30, spread: 50, origin: { y: 0.6 } });
        showToast(language === 'ko' ? '파일이 다운로드되었습니다!' : language === 'ja' ? '다운로드 완료!' : 'Downloaded!');
      }
    } catch (e) {
      showToast(language === 'ko' ? '다운로드 실패' : language === 'ja' ? '다운로드 실패' : 'Download failed');
    }
  };

  const handlePostShareMore = async (post: any) => {
    await handleShareFeed(post.id);
  };

  const handleLikeFeed = async (id: string) => {
    const targetId = String(id);
    const targetPost = feedPosts.find(p => String(p.id) === targetId);
    if (!targetPost) return;

    const newLiked = !targetPost.liked;
    const currentLikes = typeof targetPost.likes === 'number' ? targetPost.likes : 0;
    const newLikes = newLiked ? currentLikes + 1 : Math.max(0, currentLikes - 1);

    // 1. Optimistic UI update
    setFeedPosts(prev => prev.map(p => {
      if (String(p.id) === targetId) {
        return {
          ...p,
          liked: newLiked,
          likes: newLikes
        };
      }
      return p;
    }));

    // 2. Update local storage liked status
    try {
      const likedIds: string[] = JSON.parse(localStorage.getItem('WALWAL_LIKED_POST_IDS') || '[]');
      const nextIds = newLiked ? [...new Set([...likedIds, targetId])] : likedIds.filter(x => x !== targetId);
      localStorage.setItem('WALWAL_LIKED_POST_IDS', JSON.stringify(nextIds));
      saveFeedInteraction(targetId, { liked: newLiked, likes: newLikes });
    } catch (e) { }

    // 3. Direct Cloud Firestore sync with the computed newLikes value
    try {
      await setDoc(doc(db, COLLECTIONS.POSTS, targetId), {
        likes: newLikes
      }, { merge: true });
    } catch (err) {
      console.warn('Failed to update likes in Firestore:', err);
    }
  };

  const handleOpenComments = (post: any) => {
    setActiveCommentPostId(String(post.id));
    setModalCommentInput('');
  };

  const handleCloseComments = () => {
    setActiveCommentPostId(null);
    setModalCommentInput('');
    setModalCommentImage(null);
    setReplyingToComment(null);
  };

  const handleDeleteComment = async (postId: string, commentId: any) => {
    const targetPostId = String(postId);
    const targetPost = feedPosts.find(p => String(p.id) === targetPostId);
    if (!targetPost) return;

    const existing = Array.isArray(targetPost.comments) ? targetPost.comments : [];
    const targetComment = existing.find((c: any) => String(c.id) === String(commentId));
    if (targetComment && !isMyComment(targetComment)) {
      alert(language === 'ko' ? '본인이 작성한 댓글만 삭제할 수 있습니다.' : 'You can only delete your own comments.');
      return;
    }

    const newComments = existing.filter((c: any) =>
      String(c.id) !== String(commentId) &&
      String(c.parentId || '') !== String(commentId)
    );

    setFeedPosts(prev => prev.map(p => {
      if (String(p.id) === targetPostId) {
        return {
          ...p,
          comments: newComments
        };
      }
      return p;
    }));

    try {
      saveFeedInteraction(targetPostId, { comments: newComments });
      const savedIds: any[] = JSON.parse(localStorage.getItem('WALWAL_MY_COMMENT_IDS') || '[]');
      const filtered = savedIds.filter(id => String(id) !== String(commentId));
      localStorage.setItem('WALWAL_MY_COMMENT_IDS', JSON.stringify(filtered));

      await setDoc(doc(db, COLLECTIONS.POSTS, targetPostId), {
        comments: cleanForFirestore(newComments)
      }, { merge: true });
    } catch (err) {
      console.warn('Failed to sync deleted comment to Firestore:', err);
    }

    showToast(language === 'ko' ? '댓글이 삭제되었습니다.' : language === 'ja' ? '댓글이 삭제되었습니다.' : 'Comment deleted.');
  };

  const handleStartReply = (comment: any) => {
    setReplyingToComment({ id: comment.parentId || comment.id, author: comment.author });
    setModalCommentInput(`@${comment.author} `);
    setTimeout(() => {
      commentInputRef.current?.focus();
    }, 60);
  };

  const isMyComment = (c: any): boolean => {
    if (!c) return false;

    // 1. Check local session storage (comments posted from this device)
    try {
      const myIds: any[] = JSON.parse(localStorage.getItem('WALWAL_MY_COMMENT_IDS') || '[]');
      if (myIds.some(id => String(id) === String(c.id))) return true;
    } catch (e) { }

    const currentUid = auth.currentUser?.uid;
    const currentEmail = (auth.currentUser?.email || localStorage.getItem('WALWAL_USER_EMAIL') || '').toLowerCase().trim();

    // 2. Strict User ID check
    if (c.userId) {
      return Boolean(currentUid && c.userId === currentUid);
    }

    // 3. Strict Email check
    if (c.userEmail) {
      return Boolean(currentEmail && c.userEmail.toLowerCase() === currentEmail);
    }

    // If neither userId nor userEmail matches and not on this device, it is strictly NOT mine
    return false;
  };

  const handleModalSubmitComment = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isSubmittingCommentRef.current) return;
    if (!activeCommentPostId || (!modalCommentInput.trim() && !modalCommentImage)) return;

    const targetPostId = String(activeCommentPostId);
    const targetPost = feedPosts.find(p => String(p.id) === targetPostId);
    if (!targetPost) return;

    const commentText = modalCommentInput.trim();
    if (commentText) {
      const valid = validateUserContent(commentText);
      if (!valid.isValid) {
        alert(valid.message);
        return;
      }
    }

    const commentImage = modalCommentImage;
    const replyTarget = replyingToComment;

    // Set lock and immediately clear inputs to prevent double submit on mobile PWA
    isSubmittingCommentRef.current = true;
    setIsSubmittingComment(true);
    setModalCommentInput('');
    setModalCommentImage(null);
    setReplyingToComment(null);

    const newCommentId = Date.now();
    const authorName = currentCommentPet.name || currentUserDisplayName || '나';
    const authorAvatar = currentCommentPet.avatar || getDefaultDogAvatar();

    const newComment = {
      id: newCommentId,
      author: authorName,
      avatar: authorAvatar,
      text: commentText,
      image: commentImage || undefined,
      userEmail: auth.currentUser?.email || localStorage.getItem('WALWAL_USER_EMAIL') || undefined,
      userId: auth.currentUser?.uid || undefined,
      parentId: replyTarget ? replyTarget.id : undefined,
      replyToAuthor: replyTarget ? replyTarget.author : undefined,
      createdAt: language === 'ko' ? '방금 전' : (language === 'ja' ? '방금 전' : 'Just now')
    };

    const existingComments = Array.isArray(targetPost.comments) ? targetPost.comments : [];

    // Deduplication check: abort if identical comment was just submitted
    const isDup = existingComments.some((c: any) => {
      const sameAuthor = c.author === authorName;
      const sameText = (c.text || '').trim() === commentText;
      const sameParent = String(c.parentId || '') === String(replyTarget?.id || '');
      const timeDiff = Math.abs(Number(c.id) - Number(newCommentId));
      return sameAuthor && sameText && sameParent && !isNaN(timeDiff) && timeDiff < 4000;
    });

    if (isDup) {
      setTimeout(() => {
        isSubmittingCommentRef.current = false;
        setIsSubmittingComment(false);
      }, 500);
      return;
    }

    const newCommentList = deduplicateComments([...existingComments, newComment]);

    // 1. Optimistic UI update
    setFeedPosts(prev => prev.map(p => {
      if (String(p.id) === targetPostId) {
        return {
          ...p,
          comments: newCommentList
        };
      }
      return p;
    }));

    // 2. Local interactions and immediate storage cache update
    try {
      const savedIds: any[] = JSON.parse(localStorage.getItem('WALWAL_MY_COMMENT_IDS') || '[]');
      if (!savedIds.some(id => String(id) === String(newCommentId))) {
        savedIds.push(newCommentId);
        savedIds.push(String(newCommentId));
        localStorage.setItem('WALWAL_MY_COMMENT_IDS', JSON.stringify(savedIds));
      }
      saveFeedInteraction(targetPostId, { comments: newCommentList });

      // 즉시 캐시 업데이트하여 새로고침 시에도 댓글이 보존되도록 보장
      [STORAGE_KEYS.SNAPS_POSTS, STORAGE_KEYS.FEED_POSTS].forEach(storageKey => {
        try {
          const raw = localStorage.getItem(storageKey);
          if (raw) {
            const list = JSON.parse(raw);
            const updated = list.map((p: any) => String(p.id) === targetPostId ? { ...p, comments: newCommentList } : p);
            localStorage.setItem(storageKey, JSON.stringify(updated));
          }
        } catch (e) { }
      });
    } catch (e) { }

    // 3. Direct Cloud Firestore sync
    try {
      await setDoc(doc(db, COLLECTIONS.POSTS, targetPostId), {
        comments: cleanForFirestore(newCommentList)
      }, { merge: true });
    } catch (err) {
      console.warn('Failed to save comment to Firestore:', err);
    } finally {
      setTimeout(() => {
        isSubmittingCommentRef.current = false;
        setIsSubmittingComment(false);
      }, 600);
    }
  };

  const handleToggleComments = (id: string) => {
    const post = feedPosts.find(p => String(p.id) === String(id));
    if (post) {
      handleOpenComments(post);
    }
  };

  const handleSubmitComment = async (id: string, e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingCommentRef.current) return;
    const targetId = String(id);
    const commentText = newCommentText[targetId]?.trim();
    if (!commentText) return;

    const valid = validateUserContent(commentText);
    if (!valid.isValid) {
      alert(valid.message);
      return;
    }

    const targetPost = feedPosts.find(p => String(p.id) === targetId);
    if (!targetPost) return;

    isSubmittingCommentRef.current = true;
    setIsSubmittingComment(true);
    setNewCommentText(prev => ({ ...prev, [targetId]: '' }));

    const newCommentId = Date.now();
    const newComment = {
      id: newCommentId,
      author: myDog?.name || '나',
      avatar: myDog?.avatar || getDefaultDogAvatar(),
      text: commentText,
      userEmail: auth.currentUser?.email || localStorage.getItem('WALWAL_USER_EMAIL') || undefined,
      userId: auth.currentUser?.uid || undefined,
      createdAt: language === 'ko' ? '방금 전' : 'Just now'
    };

    const existingComments = Array.isArray(targetPost.comments) ? targetPost.comments : [];
    const newCommentList = deduplicateComments([...existingComments, newComment]);

    setFeedPosts(prev => prev.map(p => {
      if (String(p.id) === targetId) {
        return {
          ...p,
          comments: newCommentList
        };
      }
      return p;
    }));

    try {
      const savedIds: any[] = JSON.parse(localStorage.getItem('WALWAL_MY_COMMENT_IDS') || '[]');
      if (!savedIds.some(sid => String(sid) === String(newCommentId))) {
        savedIds.push(newCommentId);
        savedIds.push(String(newCommentId));
        localStorage.setItem('WALWAL_MY_COMMENT_IDS', JSON.stringify(savedIds));
      }
      saveFeedInteraction(targetId, { comments: newCommentList });
      await setDoc(doc(db, COLLECTIONS.POSTS, targetId), {
        comments: cleanForFirestore(newCommentList)
      }, { merge: true });
    } catch (err) {
      console.warn('Failed to save inline comment to Firestore:', err);
    } finally {
      setTimeout(() => {
        isSubmittingCommentRef.current = false;
        setIsSubmittingComment(false);
      }, 600);
    }
  };

  return (
    <div className="page-root">
      {/* Header */}
      <div className="page-header row-between">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {(showBookmarkedOnly || (viewMode === 'feed' && selectedFeedPostId)) && (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '6px', marginLeft: '-6px' }}
              onClick={() => {
                if (showBookmarkedOnly) {
                  setShowBookmarkedOnly(false);
                } else if (selectedFeedPostId) {
                  setSelectedFeedPostId(null);
                  setViewMode('grid');
                }
              }}
              aria-label={language === 'ko' ? '뒤로가기' : 'Back'}
              title={language === 'ko' ? '뒤로가기' : 'Back'}
            >
              <ArrowLeft size={24} />
            </button>
          )}
          <div
            style={{ cursor: 'pointer' }}
            onClick={() => {
              setSelectedFeedPostId(null);
              setShowBookmarkedOnly(false);
              if (scrollContainerRef.current) {
                scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
          >
            <h2 className="title-lg" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {showBookmarkedOnly
                ? (language === 'ko' ? '저장한 게시물' : language === 'ja' ? '保存済みスナップ' : 'Saved Posts')
                : viewMode === 'feed'
                  ? (language === 'ko' ? '피드' : language === 'ja' ? 'スナップフィード' : 'Snaps Feed')
                  : (language === 'ko' ? '피드 앨범' : language === 'ja' ? 'スナップアルバム' : 'Snaps Album')}
              {showBookmarkedOnly && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowBookmarkedOnly(false);
                  }}
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: '#f3f4f6',
                    color: '#4b5563',
                    border: '1px solid #e5e7eb',
                    cursor: 'pointer'
                  }}
                >
                  {language === 'ko' ? '전체 피드' : 'All Feeds'}
                </button>
              )}
            </h2>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            className="snaps-view-toggle-btn"
            onClick={() => setViewMode(prev => prev === 'grid' ? 'feed' : 'grid')}
            title={viewMode === 'feed' ? (language === 'ko' ? '앨범 모아보기' : language === 'ja' ? 'アルバム表示' : 'Grid View') : (language === 'ko' ? '피드로 보기' : language === 'ja' ? 'フィード表示' : 'Feed View')}
            aria-label={viewMode === 'feed' ? (language === 'ko' ? '앨범 모아보기' : language === 'ja' ? 'アルバム表示' : 'Grid View') : (language === 'ko' ? '피드로 보기' : language === 'ja' ? 'フィード表示' : 'Feed View')}
          >
            {viewMode === 'feed' ? <LayoutGrid size={20} /> : <Square size={19} />}
          </button>
          <button
            className="btn-ghost" onClick={() => fileInputRef.current?.click()}
          >
            <Plus size={24} strokeWidth={2} />
          </button>
        </div>
        <input
          type="file"
          accept="image/*"
          ref={fileInputRef}
          style={{ display: 'none' }}
          onChange={handleFileSelect}
        />
      </div>

      <div
        ref={scrollContainerRef}
        className="snaps-scroll-container"
        style={{
          flex: 1,
          overflowX: 'hidden',
          overflowY: 'auto',
          scrollBehavior: 'smooth',
          WebkitOverflowScrolling: 'touch',
          overscrollBehaviorY: 'contain'
        }}
      >
        <div className="section-gap">
          {feedPosts.length === 0 ? (
            <div style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '60px 20px',
              textAlign: 'center',
              gap: '16px'
            }}>
              <div style={{
                width: '72px',
                height: '72px',
                borderRadius: '50%',
                background: 'rgba(255, 179, 32, 0.12)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}>
                <Camera size={34} color="#FF9E58" />
              </div>
              <div>
                <h3 style={{ fontSize: '1.1rem', fontWeight: 800, color: '#000', marginBottom: '6px' }}>
                  {language === 'ko' ? '등록된 피드가 없습니다' : language === 'ja' ? '登録されたスナップがありません' : 'No Feeds Yet'}
                </h3>
                <p style={{ fontSize: '0.88rem', color: '#64748B', margin: 0, lineHeight: 1.5 }}>
                  {language === 'ko'
                    ? '첫 번째 피드를 작성하거나 AR 톡으로\n반려견의 일상을 공유해보세요!'
                    : language === 'ja'
                      ? '最初のスナップを投稿するかARカメラで\nわんちゃんの日常を共有してみましょう！'
                      : 'Share your pet\'s moments with AR camera\nand save the first Snap!'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('walwal_switch_tab', { detail: 'ar' }));
                }}
                className="btn">
                <Camera size={18} />
                <span>{language === 'ko' ? 'AR 톡' : language === 'ja' ? 'ARカメラで撮影する' : 'Open AR Camera'}</span>
              </button>
            </div>
          ) : (
            (() => {
              const renderAlbumCard = (post: any) => {
                const isVideo = Boolean(
                  post.isVideo ||
                  (post.feedImage && typeof post.feedImage === 'string' && (post.feedImage.endsWith('.webm') || post.feedImage.endsWith('.mp4') || post.feedImage.includes('video')))
                );
                const hasValidPoster = Boolean(
                  post.poster &&
                  typeof post.poster === 'string' &&
                  (post.poster.startsWith('data:image') || (post.poster.startsWith('http') && !post.poster.endsWith('.webm') && !post.poster.endsWith('.mp4')))
                );
                const hasPlayableVideo = Boolean(
                  post.feedImage &&
                  typeof post.feedImage === 'string' &&
                  !post.feedImage.startsWith('indexeddb:') &&
                  (post.feedImage.startsWith('blob:') || post.feedImage.startsWith('http'))
                );

                return (
                  <div
                    key={post.id}
                    id={`album-post-${post.id}`}
                    className={`snaps-album-card ${activeMenuPostId === post.id ? 'active-menu' : ''}`}
                    onClick={async () => {
                      if (activeMenuPostId) {
                        setActiveMenuPostId(null);
                        return;
                      }
                      if (isVideo && (!post.feedImage || post.feedImage.startsWith('indexeddb:'))) {
                        const playable = await ensureVideoPlayable(post);
                        if (playable) {
                          post.feedImage = playable;
                        }
                      }
                      setSelectedFeedPostId(String(post.id));
                      setViewMode('feed');
                    }}
                  >
                    {/* Media Thumbnail Container */}
                    <div className="snaps-album-thumb-container">
                      {isVideo ? (
                        hasValidPoster ? (
                          <img
                            src={post.poster}
                            alt={post.name || 'Snap'}
                            className="snaps-album-thumb"
                            loading="lazy"
                            onError={(e) => {
                              (e.currentTarget as HTMLImageElement).src = post.avatar || getDefaultDogAvatar();
                            }}
                          />
                        ) : hasPlayableVideo ? (
                          <video
                            src={`${post.feedImage}#t=0.001`}
                            className="snaps-album-thumb"
                            muted
                            playsInline
                            preload="metadata"
                            style={{
                              transform: post.rotation ? `rotate(${post.rotation}deg)` : undefined,
                              objectFit: 'cover'
                            }}
                          />
                        ) : (
                          <img
                            src={post.avatar || getDefaultDogAvatar()}
                            alt={post.name || 'Snap'}
                            className="snaps-album-thumb snaps-album-fallback"
                            loading="lazy"
                          />
                        )
                      ) : (
                        <img
                          src={(post.feedImage && !post.feedImage.startsWith('indexeddb:')) ? post.feedImage : (post.poster || post.avatar || getDefaultDogAvatar())}
                          alt={post.name || 'Snap'}
                          className="snaps-album-thumb"
                          loading="lazy"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src = post.avatar || getDefaultDogAvatar();
                          }}
                        />
                      )}

                      {/* Gradient Overlay */}
                      <div className="snaps-album-overlay" />

                      {/* Video Indicator Centered on Image */}
                      {isVideo && (
                        <div className="snaps-album-video-badge">
                          <Play size={12} fill="#fff" />
                        </div>
                      )}
                    </div>


                    {/* Dropdown Menu (수정 / 삭제 혹은 신고 / 차단) */}
                    {activeMenuPostId === post.id && (() => {
                      const isMyPost = checkIsMyPost(post);
                      return (
                        <div
                          className="snaps-album-dropdown"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isMyPost ? (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingPost({ ...post });
                                  setEditText(post.recentThought || '');
                                  setActiveMenuPostId(null);
                                }}
                              >
                                <Edit3 size={14} />
                                <span>{t.snaps?.editPost || t.feed?.editPost || (language === 'ko' ? '수정' : language === 'ja' ? '編集' : 'Edit')}</span>
                              </button>
                              <button
                                type="button"
                                className="delete"
                                onClick={() => handleDeletePost(post.id)}
                              >
                                <Trash2 size={14} />
                                <span>{t.snaps?.deletePost || t.feed?.deletePost || (language === 'ko' ? '삭제' : language === 'ja' ? '削除' : 'Delete')}</span>
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveMenuPostId(null);
                                  setReportTarget({
                                    type: 'post',
                                    id: String(post.id),
                                    author: post.name || post.ownerName || 'unknown',
                                    content: post.recentThought || ''
                                  });
                                }}
                              >
                                <Flag size={14} color="#E53E3E" />
                                <span style={{ color: '#E53E3E' }}>{language === 'ko' ? '게시글 신고' : language === 'ja' ? '投稿を通報' : 'Report Post'}</span>
                              </button>
                              <button
                                type="button"
                                className="delete"
                                onClick={() => {
                                  setActiveMenuPostId(null);
                                  const targetUser = post.name || post.ownerName;
                                  const confirmMsg = language === 'ko'
                                    ? `'${targetUser}' 사용자를 차단하시겠습니까? 이 사용자의 모든 글이 숨겨집니다.`
                                    : language === 'ja'
                                      ? `'${targetUser}' をブロックしますか？このユーザーのすべての投稿が非表示になります。`
                                      : `Block '${targetUser}'? All posts from this user will be hidden.`;
                                  const alertMsg = language === 'ko'
                                    ? '사용자가 차단되었습니다.'
                                    : language === 'ja'
                                      ? 'ユーザーをブロックしました。'
                                      : 'User has been blocked.';
                                  if (window.confirm(confirmMsg)) {
                                    blockUser(targetUser);
                                    alert(alertMsg);
                                  }
                                }}
                              >
                                <ShieldAlert size={14} />
                                <span>{language === 'ko' ? '작성자 차단' : language === 'ja' ? '投稿者をブロック' : 'Block User'}</span>
                              </button>
                            </>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              };

              const getFormattedPostDate = (createdAt?: string | number, clientCreatedAt?: string) => {
                const timeVal = createdAt || clientCreatedAt;
                if (!timeVal) return '';
                const d = new Date(timeVal);
                if (isNaN(d.getTime())) return '';
                const now = new Date();
                const isToday = d.getFullYear() === now.getFullYear() &&
                  d.getMonth() === now.getMonth() &&
                  d.getDate() === now.getDate();

                const localeStr = language === 'ko' ? 'ko-KR' : language === 'ja' ? 'ja-JP' : language === 'es' ? 'es-ES' : 'en-US';

                const dateStr = d.toLocaleDateString(localeStr, {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric'
                });

                if (isToday) {
                  const timeStr = d.toLocaleTimeString(localeStr, {
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: true
                  });
                  return `${dateStr} ${timeStr}`;
                }
                return dateStr;
              };

              const renderVerticalFeedCard = (post: any) => {
                const isVideo = Boolean(
                  post.isVideo ||
                  (post.feedImage && typeof post.feedImage === 'string' && (post.feedImage.endsWith('.webm') || post.feedImage.endsWith('.mp4') || post.feedImage.includes('video')))
                );
                const isMyPost = checkIsMyPost(post);
                const formattedDate = getFormattedPostDate(post.createdAt, post.clientCreatedAt);

                return (
                  <div
                    key={post.id}
                    id={`feed-post-${post.id}`}
                    className={`snaps-feed-card${String(activeFeedMenuId) === String(post.id) ? ' active' : ''}`}
                  >
                    {/* 1. Header (User & 3-Dots Menu) */}
                    <div className="snaps-feed-card-header">
                      <div
                        className="snaps-feed-card-user"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenDogProfile(post.name, post.avatar, post);
                        }}
                        style={{ cursor: 'pointer' }}
                        title={language === 'ko' ? `${post.name || '강아지'} 프로필 보기` : 'View profile'}
                      >
                        <img
                          src={post.avatar || getDefaultDogAvatar(post.name || post.breed)}
                          alt={post.name || 'Dog'}
                          className="snaps-feed-avatar"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src = getDefaultDogAvatar(post.name || post.breed);
                          }}
                        />
                        <div className="snaps-feed-user-info">
                          <span className="snaps-feed-user-name">{post.name || '댕댕이'}</span>
                          <span className="snaps-feed-user-sub">
                            {formattedDate || post.breed || '피드샷'}
                          </span>
                        </div>
                      </div>

                      {/* 타인 글: 팔로우 / 언팔로우 버튼 */}
                      {!isMyPost && (
                        <div className="snaps-feed-header-follow">
                          <button
                            type="button"
                            className={`snaps-feed-follow-btn ${followedUsers.includes(post.name || post.ownerName || 'unknown') ? 'following' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleFollow(post.name || post.ownerName || 'unknown');
                            }}
                          >
                            {followedUsers.includes(post.name || post.ownerName || 'unknown')
                              ? (language === 'ko' ? '팔로잉' : language === 'ja' ? 'フォロー中' : 'Following')
                              : (language === 'ko' ? '팔로우' : language === 'ja' ? 'フォロー' : 'Follow')}
                          </button>
                        </div>
                      )}

                      {/* 본인 글: 상단 우측 점 세개 메뉴 버튼 */}
                      {isMyPost && (
                        <div className="snaps-feed-header-actions">
                          <button
                            type="button"
                            className="snaps-feed-action-icon-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveFeedMenuId(String(activeFeedMenuId) === String(post.id) ? null : String(post.id));
                            }}
                            aria-label={language === "ko" ? "더보기 메뉴" : language === "ja" ? "メニュー" : "More menu"}
                            title={language === "ko" ? "메뉴" : language === "ja" ? "메뉴" : "Menu"}
                          >
                            <AlignRight size={20} color="#fff" />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* 2. Media Container */}
                    {isVideo ? (
                      <FeedVideoCard post={post} />
                    ) : (
                      <div
                        className="snaps-feed-media-container"
                        style={{
                          aspectRatio: post.cropRatio === '1:1' ? '1 / 1' : post.cropRatio === '9:16' ? '9 / 16' : post.cropRatio === '16:9' ? '16 / 9' : undefined,
                          overflow: 'hidden',
                          position: 'relative',
                          zIndex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '100%',
                          maxHeight: '75vh',
                          background: '#0f172a'
                        }}
                      >
                        <img
                          src={(post.feedImage && !post.feedImage.startsWith('indexeddb:')) ? post.feedImage : (post.poster || post.avatar || getDefaultDogAvatar())}
                          alt={post.name || 'Snap'}
                          className="snaps-feed-media"
                          loading="lazy"
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'cover',
                            display: 'block'
                          }}
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src = post.avatar || getDefaultDogAvatar();
                          }}
                        />
                      </div>
                    )}

                    {/* 3. Instagram Actions (Like, Comment, Repost/Share, Send, Bookmark) */}
                    <div className="snaps-insta-actions-row">
                      <div className="snaps-insta-actions-left">
                        {/* 좋아요 */}
                        <button
                          type="button"
                          className={`snaps-insta-btn like-btn ${post.liked ? 'liked' : ''}`}
                          onClick={() => handleLikeFeed(post.id)}
                          aria-label={post.liked ? (language === 'ko' ? '좋아요 취소' : 'Unlike') : (language === 'ko' ? '좋아요' : 'Like')}
                        >
                          <Heart
                            size={24}
                            fill={post.liked ? '#FF3040' : 'none'}
                            color={post.liked ? '#FF3040' : '#111827'}
                            strokeWidth={post.liked ? 0 : 2}
                          />
                          <span className="snaps-insta-count">{formatSocialCount(post.likes || 0, language)}</span>
                        </button>

                        {/* 댓글 */}
                        <button
                          type="button"
                          className="snaps-insta-btn comment-btn"
                          onClick={() => handleOpenComments(post)}
                          aria-label={language === 'ko' ? '댓글' : 'Comment'}
                        >
                          <MessageCircle
                            size={23}
                            color="#111827"
                            strokeWidth={2}
                          />
                          <span className="snaps-insta-count">{formatSocialCount((post.comments || []).length, language)}</span>
                        </button>

                        {/* 공유 (종이비행기) */}
                        <button
                          type="button"
                          className="snaps-insta-btn send-btn"
                          onClick={() => handleShareFeed(post.id)}
                          aria-label={language === 'ko' ? '공유' : 'Share'}
                        >
                          <Send
                            size={21}
                            color="#111827"
                            strokeWidth={2}
                            style={{ transform: 'rotate(12deg)' }}
                          />
                          <span className="snaps-insta-count">{formatSocialCount(post.shares || 0, language)}</span>
                        </button>
                      </div>

                      <div className="snaps-insta-actions-right">
                        {/* 북마크 (게시물 저장) */}
                        <button
                          type="button"
                          className={`snaps-insta-btn bookmark-btn ${bookmarkedPostIds.map(String).includes(String(post.id)) ? 'bookmarked' : ''}`}
                          onClick={() => handleToggleBookmark(post.id)}
                          aria-label={bookmarkedPostIds.map(String).includes(String(post.id)) ? (language === 'ko' ? '저장 취소' : 'Unsave') : (language === 'ko' ? '게시물 저장' : 'Save')}
                        >
                          <Bookmark
                            size={23}
                            fill={bookmarkedPostIds.map(String).includes(String(post.id)) ? '#111827' : 'none'}
                            color="#111827"
                            strokeWidth={2}
                          />
                        </button>
                      </div>
                    </div>

                    {/* 4. Instagram Feed Details (Caption, Comments link) */}
                    <div className="snaps-feed-content-body">

                      {/* 본문 / 속마음 */}
                      {post.recentThought && (
                        <div className="snaps-insta-caption">
                          <span className="snaps-insta-caption-author">{post.name || '댕댕이'}</span>
                          <span className="snaps-insta-caption-text">{stripQuotes(post.recentThought)}</span>
                        </div>
                      )}

                      {/* 댓글 링크 / 댓글 달기 */}
                      {post.comments && post.comments.length > 0 ? (
                        <button
                          type="button"
                          className="snaps-insta-comments-toggle"
                          onClick={() => handleOpenComments(post)}
                        >
                          {language === 'ko'
                            ? `댓글 ${post.comments.length}개 모두 보기`
                            : language === 'ja'
                              ? `コメント${post.comments.length}件をすべて見る`
                              : `View all ${post.comments.length} comments`}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="snaps-insta-comments-toggle empty"
                          onClick={() => handleOpenComments(post)}
                        >
                          {language === 'ko' ? '댓글 달기...' : language === 'ja' ? 'コメントを追加...' : 'Add a comment...'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              };

              const visiblePosts = feedPosts.filter(p => {
                if (isUserBlocked(p.name) || isUserBlocked(p.ownerName)) return false;
                if (showBookmarkedOnly) {
                  return bookmarkedPostIds.map(String).includes(String(p.id));
                }
                return true;
              });

              if (showBookmarkedOnly && visiblePosts.length === 0) {
                return (
                  <div style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '80px 20px',
                    textAlign: 'center',
                    gap: '12px'
                  }}>
                    <div style={{
                      width: '60px',
                      height: '60px',
                      borderRadius: '50%',
                      background: '#F1F5F9',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}>
                      <Bookmark size={30} color="#94A3B8" />
                    </div>
                    <div style={{ fontSize: '1.08rem', fontWeight: 600, color: '#1E293B' }}>
                      {language === 'ko' ? '저장한 게시물이 없습니다' : language === 'ja' ? '保存済みの投稿はありません' : 'No saved posts'}
                    </div>
                    <p style={{ fontSize: '0.88rem', color: '#64748B', margin: '0 0 8px 0' }}>
                      {language === 'ko' ? '피드 우측의 북마크 아이콘을 눌러 마음에 드는 게시물을 저장해 보세요.' : 'Bookmark posts to save and view them here.'}
                    </p>
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ padding: '8px 20px', fontSize: '0.9rem', borderRadius: '20px' }}
                      onClick={() => setShowBookmarkedOnly(false)}
                    >
                      {language === 'ko' ? '전체 피드 보기' : 'Browse All Feeds'}
                    </button>
                  </div>
                );
              }

              return (
                <>
                  {activeMenuPostId && (
                    <div
                      className="snaps-dropdown-backdrop"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveMenuPostId(null);
                      }}
                    />
                  )}
                  {viewMode === 'feed' ? (
                    <div className="snaps-feed-view-wrapper">
                      <div className="snaps-feed-list">
                        {visiblePosts.map(renderVerticalFeedCard)}
                      </div>
                    </div>
                  ) : (
                    <div className="snaps-album-grid">
                      <div className="snaps-album-column">
                        {visiblePosts.filter((_, idx) => idx % 2 === 0).map(renderAlbumCard)}
                      </div>
                      <div className="snaps-album-column">
                        {visiblePosts.filter((_, idx) => idx % 2 !== 0).map(renderAlbumCard)}
                      </div>
                    </div>
                  )}
                </>
              );
            })()
          )}
        </div>
      </div>

      {/* Feed Registration Modal */}
      {
        feedDraft && (
          <div className="snaps-modal-overlay">
            <div className="snaps-modal-container">
              {/* Header (Clean Style) */}
              <div className="snaps-modal-header" style={{ justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <button onClick={handleClearFeedDraft} className="btn-ghost snaps-modal-close-btn">
                    <ArrowLeft size={24} />
                  </button>
                  <div className="snaps-modal-header-title ">
                    <h2 className="title-lg">
                      {language === 'ko' ? '피드샷' : language === 'ja' ? 'スナップ' : language === 'es' ? 'Foto / Video' : 'Pet Studio'}
                    </h2>
                  </div>
                </div>
              </div>


              <div className="snaps-modal-body">

                {/* Body (피드샷 온전 노출 + 회전/비율 편집 바) */}

                {/* 편집 툴바 (회전 및 종횡비 자르기) */}
                {feedDraft.image && (
                  <div className="snaps-edit-toolbar">
                    <div className="snaps-toolbar-section lucide">
                      <button
                        type="button"
                        className="snaps-tool-btn"
                        onClick={handleRotateLeft}
                        title={language === 'ko' ? '왼쪽으로 90° 회전' : language === 'ja' ? '左に90°回転' : 'Rotate Left 90°'}
                      >
                        <Undo size={15} strokeWidth={2.4} />
                      </button>
                      <button
                        type="button"
                        className="snaps-tool-btn"
                        onClick={handleRotateRight}
                        title={language === 'ko' ? '오른쪽으로 90° 회전' : language === 'ja' ? '右に90°回転' : 'Rotate Right 90°'}
                      >
                        <Redo size={15} strokeWidth={2.4} />
                      </button>
                    </div>


                    <div className="snaps-toolbar-section snaps-ratio-section">
                      {([
                        { id: 'original', className: 'ratio-original', title: language === 'ko' ? '원본 (초기화)' : language === 'ja' ? '原本 (リセット)' : 'Original (Reset)' },
                        { id: '1:1', className: 'ratio-square ratio-1-1', title: '1:1' },
                        { id: '9:16', className: 'ratio-vertical ratio-9-16', title: language === 'ko' ? '세로 (9:16)' : '9:16' },
                        { id: '16:9', className: 'ratio-horizontal ratio-16-9', title: language === 'ko' ? '가로 (16:9)' : '16:9' },
                      ] as const).map(item => {
                        const isSelected = editCropRatio === item.id;
                        const isOriginal = item.id === 'original';
                        const showResetIcon = isOriginal && !isSelected;

                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`snaps-ratio-btn ${item.className} ${isSelected ? 'active' : ''}`}
                            onClick={() => {
                              if (isOriginal) {
                                handleResetEdit();
                              } else {
                                handleSetCropRatio(item.id);
                              }
                            }}
                            title={item.title}
                            aria-label={item.title}
                          >
                            {isSelected && <Check size={14} strokeWidth={2.6} />}
                            {showResetIcon && <RotateCcw size={12} strokeWidth={2.4} />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="snaps-modal-media-wrapper">
                  {feedDraft.image ? (
                    (typeof feedDraft.image === 'string' && (feedDraft.image.startsWith('blob:') || feedDraft.image.endsWith('.webm') || feedDraft.image.endsWith('.mp4'))) ? (
                      (() => {
                        const isRotated90 = editRotation === 90 || editRotation === 270;
                        const containerAspect = editCropRatio === '1:1' ? '1 / 1' : editCropRatio === '9:16' ? '9 / 16' : editCropRatio === '16:9' ? '16 / 9' : (isRotated90 ? '16 / 9' : '9 / 16');

                        // When rotated 90 or 270 deg: DOM width is container height, DOM height is container width
                        // This guarantees exact 1:1 pixel mapping with the container without any scaling or zoom!
                        const videoW = isRotated90
                          ? (draftCropDim.h > 0 ? `${draftCropDim.h}px` : (editCropRatio === '1:1' ? '100%' : '56.25%'))
                          : '100%';
                        const videoH = isRotated90
                          ? (draftCropDim.w > 0 ? `${draftCropDim.w}px` : (editCropRatio === '1:1' ? '100%' : '177.78%'))
                          : '100%';

                        return (
                          <div
                            ref={draftCropContainerRef}
                            className="snaps-video-crop-container"
                            style={{
                              aspectRatio: containerAspect,
                              width: '100%',
                              alignSelf: 'stretch',
                              maxHeight: '65vh',
                              overflow: 'hidden',
                              borderRadius: '16px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              position: 'relative',
                              background: '#0f172a'
                            }}
                          >
                            <video
                              src={feedDraft.image}
                              poster={displayImage || feedDraft.poster}
                              autoPlay
                              loop
                              muted={isDraftVideoMuted}
                              playsInline
                              style={isRotated90 ? {
                                position: 'absolute',
                                top: '50%',
                                left: '50%',
                                width: videoW,
                                height: videoH,
                                transform: `translate(-50%, -50%) rotate(${editRotation}deg)`,
                                objectFit: 'contain',
                                transition: 'transform 0.25s ease'
                              } : {
                                transform: editRotation ? `rotate(${editRotation}deg)` : undefined,
                                objectFit: 'cover',
                                objectPosition: editRotation === 180 ? 'bottom center' : 'top center',
                                width: '100%',
                                height: '100%',
                                transition: 'transform 0.25s ease'
                              }}
                            />
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setIsDraftVideoMuted(prev => !prev);
                              }}
                              style={{
                                position: 'absolute',
                                bottom: '14px',
                                right: '14px',
                                zIndex: 25,
                                background: 'rgba(0,0,0,0.65)',
                                backdropFilter: 'blur(6px)',
                                border: 'none',
                                borderRadius: '50%',
                                width: '36px',
                                height: '36px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: '#fff',
                                cursor: 'pointer',
                                boxShadow: '0 2px 8px rgba(0,0,0,0.35)'
                              }}
                              title={isDraftVideoMuted ? '소리 켜기' : '소리 끄기'}
                            >
                              {isDraftVideoMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}
                            </button>
                          </div>
                        );
                      })()
                    ) : (
                      <div
                        style={{
                          width: '100%',
                          alignSelf: 'stretch',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: '16px',
                          overflow: 'hidden',
                          background: '#0f172a'
                        }}
                      >
                        <img
                          src={displayImage}
                          alt="Preview"
                          style={{
                            width: '100%',
                            height: 'auto',
                            maxHeight: '65vh',
                            display: 'block',
                            objectFit: 'contain',
                            borderRadius: '16px',
                            transition: 'all 0.2s ease'
                          }}
                        />
                      </div>
                    )
                  ) : (
                    <div className="snaps-empty-media">
                      <ImageIcon size={48} opacity={0.5} />

                      {/* Pet Selector Chips (아이콘 없이 이름만, 다중 선택 및 가로 스와이프 지원) */}
                      <div className={`pet-selector-chips-wrapper ${petOptions.length > 3 ? 'start-align' : ''}`}>
                        {petOptions.map(option => {
                          const isSelected = selectedPetIds.includes(option.id);
                          return (
                            <button
                              key={option.id}
                              onClick={() => handleTogglePet(option.id)}
                              type="button"
                              className={`pet-chip-btn ${isSelected ? 'active' : ''}`}
                            >
                              <span>{option.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Floating Retake / Re-record Button on top of media wrapper */}
                  <button
                    type="button"
                    onClick={handleRetake}
                    className="snaps-modal-retake-btn"
                    title={feedDraft.isVideo
                      ? (language === 'ko' ? '다시' : language === 'ja' ? '再録画' : 'Re-record')
                      : (language === 'ko' ? '다시' : language === 'ja' ? '再撮影' : 'Retake')}
                  >
                    <RotateCcw size={18} strokeWidth={2.5} />
                  </button>
                </div>
              </div>



              {/* Bottom Actions (Floating Glass Dock) */}
              <div className="snaps-modal-action-wrapper">
                {/* 1. Instagram */}
                <button onClick={handleShareInstagram}>
                  <div className={`share-icon-btn instagram ${selectedPlatform === 'instagram' ? 'selected' : ''}`}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect><path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path><line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line></svg>
                  </div>
                  <span>Instagram</span>
                </button>

                {/* 2. TikTok */}
                <button onClick={handleShareTikTok}>
                  <div className={`share-icon-btn tiktok ${selectedPlatform === 'tiktok' ? 'selected' : ''}`}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="#fff"><path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.29 0 .58.04.85.12V9.4a6.33 6.33 0 0 0-.85-.06A6.34 6.34 0 0 0 3.14 15.7a6.34 6.34 0 0 0 9.06 5.67V12.1a8.16 8.16 0 0 0 5.14 1.83v-3.47a4.85 4.85 0 0 1-2.25-.77 4.8 4.8 0 0 1-1.5-1.92z" /></svg>
                  </div>
                  <span>TikTok</span>
                </button>

                {/* 3. YouTube */}
                <button onClick={handleShareYouTube}>
                  <div className={`share-icon-btn youtube ${selectedPlatform === 'youtube' ? 'selected' : ''}`}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="#fff"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.5 12 3.5 12 3.5s-7.505 0-9.377.55a3.016 3.016 0 0 0-2.122 2.136C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.55 9.376.55 9.376.55s7.505 0 9.377-.55a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" /></svg>
                  </div>
                  <span>YouTube</span>
                </button>

                {/* 4. 다운로드 */}
                <button onClick={handleDownloadOnly}>
                  <div className={`share-icon-btn download ${selectedPlatform === 'download' ? 'selected' : ''}`}>
                    <Download size={22} color="#121212" />
                  </div>
                  <span>{t.share?.download || (language === 'ko' ? '다운로드' : language === 'ja' ? 'ダウンロード' : 'Download')}</span>
                </button>

                {/* 5. 더 보기 */}
                <button onClick={handleShareMore}>
                  <div className={`share-icon-btn more ${selectedPlatform === 'more' ? 'selected' : ''}`}>
                    <Share2 size={22} color="#121212" />
                  </div>
                  <span>{t.share?.more || (language === 'ko' ? '더 보기' : language === 'ja' ? 'その他' : 'More')}</span>
                </button>

                {/* 6. 피드샷 (노란색 #FF9E58 + 북마크 아이콘) */}
                <button onClick={handlePostFeedDraft} disabled={isPostingDraft}>
                  <div className={`share-icon-btn snaps ${isPostingDraft ? 'opacity-60' : ''}`}>
                    <Bone size={22} color="#fff" />
                  </div>
                  <span className="share-label-snaps share-label-feed">
                    {isPostingDraft ? (language === 'ko' ? '저장 중...' : language === 'ja' ? '保存中...' : 'Saving...') : (language === 'ko' ? '내피드' : language === 'ja' ? '保存' : 'Feed')}
                  </span>
                </button>
              </div>

            </div>
          </div>
        )
      }

      {/* Photo Album Detail Modal (Pet Studio style large view with SNS share dock) */}
      {
        selectedDetailPost && (
          <div className="snaps-modal-overlay" onClick={() => setSelectedDetailPost(null)}>
            <div className="snaps-modal-container" onClick={(e) => e.stopPropagation()}>
              {/* Header */}
              <div className="snaps-modal-header row-between">
                <div className="snaps-modal-header-title">
                  <h2 className="title-lg">
                    {selectedDetailPost.name ? `${selectedDetailPost.name}` : (t.tabs?.snaps || '피드샷')}
                  </h2>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {checkIsMyPost(selectedDetailPost) && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingPost({ ...selectedDetailPost });
                          setEditText(selectedDetailPost.recentThought || '');
                          setSelectedDetailPost(null);
                        }}
                        className="btn-ghost"
                        style={{ padding: '4px' }}
                        title={t.snaps?.editPost || (language === 'ko' ? '수정' : language === 'ja' ? '編集' : 'Edit')}
                      >
                        <Edit3 size={20} />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const idToDelete = selectedDetailPost.id;
                          setSelectedDetailPost(null);
                          handleDeletePost(idToDelete);
                        }}
                        className="btn-ghost"
                        style={{ padding: '4px' }}
                        title={t.snaps?.deletePost || (language === 'ko' ? '삭제' : language === 'ja' ? '削除' : 'Delete')}
                      >
                        <Trash2 size={20} />
                      </button>
                    </>
                  )}
                  <button onClick={() => setSelectedDetailPost(null)} className="btn-ghost snaps-modal-close-btn">
                    <X size={24} />
                  </button>
                </div>
              </div>

              {/* Body: High-resolution media + thought card */}
              <div className="snaps-modal-body">
                <div
                  className="snaps-modal-media-wrapper"
                  style={{
                    aspectRatio: selectedDetailPost.cropRatio === '1:1' ? '1 / 1' : selectedDetailPost.cropRatio === '9:16' ? '9 / 16' : selectedDetailPost.cropRatio === '16:9' ? '16 / 9' : ((selectedDetailPost.rotation === 90 || selectedDetailPost.rotation === 270) ? '16 / 9' : '4 / 5'),
                    width: '100%',
                    alignSelf: 'stretch',
                    maxHeight: '75vh',
                    overflow: 'hidden',
                    position: 'relative',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: '#0f172a'
                  }}
                >
                  {selectedDetailPost.isVideo ? (
                    (() => {
                      const isRotated90 = selectedDetailPost.rotation === 90 || selectedDetailPost.rotation === 270;
                      const aspectVal = selectedDetailPost.cropRatio === '1:1' ? 1 : selectedDetailPost.cropRatio === '9:16' ? (9 / 16) : selectedDetailPost.cropRatio === '16:9' ? (16 / 9) : (isRotated90 ? (16 / 9) : (4 / 5));
                      const videoW = isRotated90 ? `${(1 / aspectVal) * 100}%` : '100%';
                      const videoH = isRotated90 ? `${aspectVal * 100}%` : '100%';

                      return (
                        <video
                          src={selectedDetailPost.feedImage}
                          poster={selectedDetailPost.poster}
                          autoPlay
                          loop
                          muted={Boolean(selectedDetailPost.isAudioMuted)}
                          playsInline
                          controls
                          onVolumeChange={(e) => {
                            if (selectedDetailPost.isAudioMuted && !e.currentTarget.muted) {
                              e.currentTarget.muted = true;
                            }
                          }}
                          style={isRotated90 ? {
                            position: 'absolute',
                            top: '50%',
                            left: '50%',
                            width: videoW,
                            height: videoH,
                            transform: `translate(-50%, -50%) rotate(${selectedDetailPost.rotation}deg)`,
                            objectFit: 'cover'
                          } : {
                            // image is already transformed,
                            objectFit: 'cover',
                            width: '100%',
                            height: '100%'
                          }}
                        />
                      );
                    })()
                  ) : (
                    <img
                      src={selectedDetailPost.feedImage}
                      alt={selectedDetailPost.name || 'Snap'}
                      style={{
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        transform: selectedDetailPost.rotation ? `rotate(${selectedDetailPost.rotation}deg)` : undefined
                      }}
                    />
                  )}
                  {selectedDetailPost.recentThought && (
                    <div className="snaps-modal-thought">
                      <p>
                        {stripQuotes(selectedDetailPost.recentThought)}
                      </p>

                      {selectedDetailPost.createdAt && (
                        <span>
                          {new Date(selectedDetailPost.createdAt).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                  )}
                </div>


              </div>

              {/* Floating Glass SNS Share Dock at the bottom */}
              <div className="snaps-modal-action-wrapper" style={{ bottom: '20px' }}>
                {/* 1. Instagram */}
                <button onClick={() => handlePostShareInstagram(selectedDetailPost)} title="Instagram">
                  <div className="share-icon-btn instagram">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect>
                      <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path>
                      <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line>
                    </svg>
                  </div>
                  <span>Instagram</span>
                </button>

                {/* 2. TikTok */}
                <button onClick={() => handlePostShareTikTok(selectedDetailPost)} title="TikTok">
                  <div className="share-icon-btn tiktok">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="#fff">
                      <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.29 0 .58.04.85.12V9.4a6.33 6.33 0 0 0-.85-.06A6.34 6.34 0 0 0 3.14 15.7a6.34 6.34 0 0 0 9.06 5.67V12.1a8.16 8.16 0 0 0 5.14 1.83v-3.47a4.85 4.85 0 0 1-2.25-.77 4.8 4.8 0 0 1-1.5-1.92z" />
                    </svg>
                  </div>
                  <span>TikTok</span>
                </button>

                {/* 3. YouTube */}
                <button onClick={() => handlePostShareYouTube(selectedDetailPost)} title="YouTube">
                  <div className="share-icon-btn youtube">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="#fff">
                      <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.5 12 3.5 12 3.5s-7.505 0-9.377.55a3.016 3.016 0 0 0-2.122 2.136C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.55 9.376.55 9.376.55s7.505 0 9.377-.55a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
                    </svg>
                  </div>
                  <span>YouTube</span>
                </button>

                {/* 4. 다운로드 */}
                <button onClick={() => handlePostDownload(selectedDetailPost)} title={t.share?.download || (language === 'ko' ? '다운로드' : language === 'ja' ? 'ダウンロード' : 'Download')}>
                  <div className="share-icon-btn download">
                    <Download size={20} color="#121212" />
                  </div>
                  <span>{t.share?.download || (language === 'ko' ? '다운로드' : language === 'ja' ? 'ダウンロード' : 'Download')}</span>
                </button>

                {/* 5. 더 보기 */}
                <button onClick={() => handlePostShareMore(selectedDetailPost)} title={t.share?.more || (language === 'ko' ? '더 보기' : language === 'ja' ? 'その他' : 'More')}>
                  <div className="share-icon-btn more">
                    <Send size={20} color="#121212" />
                  </div>
                  <span>{t.share?.more || (language === 'ko' ? '더 보기' : language === 'ja' ? 'その他' : 'More')}</span>
                </button>
              </div>
            </div>
          </div>
        )
      }

      {/* Edit Post Modal */}
      {
        editingPost && (
          <div className="snaps-modal-overlay">
            <div className="edit-post-modal-container">
              <div className="row-between mb-16 edit-post-modal-header">
                <span className="edit-post-modal-title">
                  {t.feed?.editModalTitle || (language === 'ko' ? '수정' : language === 'ja' ? 'フィード編集' : 'Edit Feed Post')}
                </span>
                <button onClick={() => setEditingPost(null)} className="btn-ghost edit-post-modal-close">
                  <X size={20} />
                </button>
              </div>

              <div className="edit-post-body">
                {/* 반려견 변경 (견주 권한) */}
                {petOptions.length > 0 && (
                  <div style={{ marginBottom: '16px' }}>
                    <label className="edit-post-label" style={{ marginBottom: '8px', display: 'block' }}>
                      {language === 'ko' ? '반려견 변경' : language === 'ja' ? 'わんちゃん変更' : 'Select Pet'}
                    </label>
                    <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
                      {petOptions.map(pet => {
                        const isSelected = editSelectedPetId === pet.id;
                        return (
                          <button
                            key={pet.id}
                            type="button"
                            onClick={() => setEditSelectedPetId(pet.id)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              padding: '6px 14px',
                              borderRadius: '20px',
                              border: isSelected ? '2px solid #FF9E58' : '1px solid #E2E8F0',
                              background: isSelected ? '#FFF7ED' : '#FFFFFF',
                              cursor: 'pointer',
                              fontWeight: isSelected ? 700 : 500,
                              fontSize: '0.85rem',
                              color: isSelected ? '#EA580C' : '#475569',
                              whiteSpace: 'nowrap',
                              transition: 'all 0.15s ease'
                            }}
                          >
                            <img
                              src={pet.avatar || getDefaultDogAvatar(pet.name)}
                              alt={pet.name}
                              style={{ width: '22px', height: '22px', borderRadius: '50%', objectFit: 'cover' }}
                            />
                            <span>{pet.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <label className="edit-post-label">
                  {t.feed?.editThoughtLabel || (language === 'ko' ? '속마음 텍스트 수정' : language === 'ja' ? '本音テキストの編集' : 'Edit Thought')}
                </label>
                <textarea
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  placeholder={t.feed?.editPlaceholder || (language === 'ko' ? '피드 내용을 입력하세요...' : language === 'ja' ? 'フィード内容を入力してください...' : 'Enter feed text...')}
                  rows={4}
                  className="edit-post-textarea"
                />
              </div>

              <div className="edit-post-actions">
                <button
                  onClick={() => setEditingPost(null)}
                  className="btn-edit-cancel"
                >
                  {t.feed?.editCancel || (language === 'ko' ? '취소' : language === 'ja' ? 'キャンセル' : 'Cancel')}
                </button>
                <button
                  onClick={handleSaveEditPost}
                  className="btn-edit-save"
                >
                  {t.feed?.editSave || (language === 'ko' ? '수정 완료' : language === 'ja' ? '編集完了' : 'Save')}
                </button>
              </div>
            </div>
          </div>
        )
      }

      {/* Dog Profile Popup Modal */}
      <DogProfileModal
        dog={profileModalDog}
        onClose={() => setProfileModalDog(null)}
        onSendNote={(targetDog) => setOwnerNoteTarget(targetDog)}
      />

      {/* Owner Note Modal */}
      <OwnerNoteModal
        isOpen={!!ownerNoteTarget}
        targetDog={ownerNoteTarget}
        onClose={() => setOwnerNoteTarget(null)}
      />

      {/* Instagram/TikTok Style Comment Bottom Sheet Modal */}
      {
        activeCommentPost && (
          <div
            className="comment-bottom-sheet-overlay"
            onClick={(e) => {
              if (e.target === e.currentTarget) handleCloseComments();
            }}
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              background: 'rgba(0, 0, 0, 0.55)',
              backdropFilter: 'blur(3px)',
              zIndex: 3500,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'flex-end',
              animation: 'fadeIn 0.2s ease-out'
            }}
          >
            <div
              className="comment-bottom-sheet-container"
              style={{
                width: '100%',
                maxWidth: '480px',
                margin: '0 auto',
                background: '#FFFFFF',
                borderTopLeftRadius: '28px',
                borderTopRightRadius: '28px',
                height: '75vh',
                maxHeight: '620px',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                boxShadow: '0 -10px 40px rgba(0, 0, 0, 0.25)',
                position: 'relative'
              }}
            >
              {/* Top Drag Handle */}
              <div
                style={{
                  width: '42px',
                  height: '4.5px',
                  background: '#333',
                  borderRadius: '3px',
                  margin: '12px auto 8px'
                }}
              />

              {/* Header */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  position: 'relative',
                  padding: '4px 16px 14px',
                  borderBottom: '1px solid #F1F5F9'
                }}
              >
                <h3 style={{ fontSize: '1.05rem', fontWeight: 800, color: '#111', margin: 0 }}>
                  {t.feed?.commentTitle || '댓글'}
                </h3>
              </div>

              {/* Comment List Body */}
              <div
                style={{
                  flex: 1,
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column'
                }}
              >
                {(() => {
                  const allComments: any[] = Array.isArray(activeCommentPost.comments) ? activeCommentPost.comments : [];
                  const rootComments = allComments.filter((c: any) => !c.parentId && !isUserBlocked(c.author));
                  const getReplies = (parentId: number) => allComments.filter((c: any) => c.parentId === parentId && !isUserBlocked(c.author));

                  if (rootComments.length === 0) {
                    return (
                      <div
                        style={{
                          flex: 1,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: '60px 20px',
                          textAlign: 'center'
                        }}
                      >
                        <h2
                          style={{
                            fontSize: '1.35rem',
                            fontWeight: 800,
                            color: '#000000',
                            marginBottom: '10px',
                            letterSpacing: '-0.02em'
                          }}
                        >
                          {t.feed?.noComments || '아직 댓글이 없습니다'}
                        </h2>
                        <p style={{ fontSize: '0.95rem', color: '#64748B', margin: 0 }}>
                          {t.feed?.beFirstComment || '댓글을 남겨보세요.'}
                        </p>
                      </div>
                    );
                  }

                  return (
                    <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
                      {rootComments.map((c: any) => {
                        const myComment = isMyComment(c);
                        const authorAvatar = c.avatar || petOptions?.find((p: any) => isSameDogName(p.name, c.author))?.avatar || getDefaultDogAvatar(c.author);

                        const cleanAuthor = (c.author || '')
                          .replace(/\s*(엄마|맘|아빠|Mom|Dad|ママ|パパ)\s*$/gi, '')
                          .trim() || c.author;

                        const replies = getReplies(c.id);

                        return (
                          <div key={c.id} style={{ display: 'flex', flexDirection: 'column' }}>
                            {/* Root Comment Row */}
                            <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                              <img
                                src={authorAvatar}
                                alt={cleanAuthor}
                                style={{
                                  width: '38px',
                                  height: '38px',
                                  borderRadius: '50%',
                                  objectFit: 'cover',
                                  background: '#F1F5F9',
                                  flexShrink: 0,
                                  border: '1px solid #E2E8F0'
                                }}
                              />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                    <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#111' }}>{cleanAuthor}</span>
                                    <span style={{ fontSize: '0.75rem', color: '#94A3B8' }}>{c.createdAt || '방금 전'}</span>
                                  </div>

                                  {myComment ? (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleDeleteComment(activeCommentPost.id, c.id);
                                      }}
                                      style={{
                                        background: '#F1F5F9',
                                        border: 'none',
                                        width: '26px',
                                        height: '26px',
                                        borderRadius: '50%',
                                        cursor: 'pointer',
                                        color: '#64748B',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        transition: 'all 0.15s',
                                        flexShrink: 0
                                      }}
                                      onMouseEnter={(e) => {
                                        e.currentTarget.style.background = '#FEE2E2';
                                        e.currentTarget.style.color = '#EF4444';
                                      }}
                                      onMouseLeave={(e) => {
                                        e.currentTarget.style.background = '#F1F5F9';
                                        e.currentTarget.style.color = '#64748B';
                                      }}
                                      title={t.feed?.deleteComment || (language === 'ko' ? '댓글 삭제' : 'Delete')}
                                      aria-label="댓글 삭제"
                                    >
                                      <X size={14} strokeWidth={2.5} />
                                    </button>
                                  ) : (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setReportTarget({
                                            type: 'comment',
                                            id: String(c.id),
                                            author: cleanAuthor,
                                            content: c.text || ''
                                          });
                                        }}
                                        title={language === 'ko' ? '댓글 신고' : language === 'ja' ? 'コメントを通報' : 'Report Comment'}
                                        style={{
                                          background: 'none',
                                          border: 'none',
                                          padding: '2px',
                                          cursor: 'pointer',
                                          color: '#CBD5E1',
                                          display: 'flex',
                                          alignItems: 'center'
                                        }}
                                        onMouseEnter={(e) => (e.currentTarget.style.color = '#EF4444')}
                                        onMouseLeave={(e) => (e.currentTarget.style.color = '#CBD5E1')}
                                      >
                                        <Flag size={13} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const confirmMsg = language === 'ko'
                                            ? `'${cleanAuthor}' 사용자를 차단하시겠습니까?`
                                            : language === 'ja'
                                              ? `'${cleanAuthor}' をブロックしますか？`
                                              : `Block user '${cleanAuthor}'?`;
                                          const alertMsg = language === 'ko'
                                            ? '사용자가 차단되었습니다.'
                                            : language === 'ja'
                                              ? 'ユーザーをブロックしました。'
                                              : 'User has been blocked.';
                                          if (window.confirm(confirmMsg)) {
                                            blockUser(cleanAuthor);
                                            alert(alertMsg);
                                          }
                                        }}
                                        title={language === 'ko' ? '작성자 차단' : language === 'ja' ? '投稿者をブロック' : 'Block User'}
                                        style={{
                                          background: 'none',
                                          border: 'none',
                                          padding: '2px',
                                          cursor: 'pointer',
                                          color: '#CBD5E1',
                                          display: 'flex',
                                          alignItems: 'center'
                                        }}
                                        onMouseEnter={(e) => (e.currentTarget.style.color = '#121212')}
                                        onMouseLeave={(e) => (e.currentTarget.style.color = '#CBD5E1')}
                                      >
                                        <ShieldAlert size={13} />
                                      </button>
                                    </div>
                                  )}
                                </div>

                                {c.text && (
                                  <p style={{ fontSize: '0.9rem', color: '#334155', margin: '4px 0 0', lineHeight: 1.45, wordBreak: 'break-word' }}>
                                    {c.text}
                                  </p>
                                )}

                                {c.image && (
                                  <div style={{ marginTop: '8px', borderRadius: '12px', overflow: 'hidden', maxWidth: '180px', maxHeight: '180px', border: '1px solid #E2E8F0', boxShadow: '0 2px 8px rgba(0,0,0,0.06)' }}>
                                    <img src={c.image} alt="Comment image" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                                  </div>
                                )}

                                {/* 답글 달기 버튼 */}
                                <div style={{ marginTop: '6px' }}>
                                  <button
                                    type="button"
                                    onClick={() => handleStartReply(c)}
                                    style={{
                                      background: 'none',
                                      border: 'none',
                                      padding: 0,
                                      fontSize: '0.78rem',
                                      fontWeight: 600,
                                      color: '#64748B',
                                      cursor: 'pointer'
                                    }}
                                  >
                                    {language === 'ko' ? '답글 달기' : language === 'ja' ? '返信' : 'Reply'}
                                  </button>
                                </div>
                              </div>
                            </div>

                            {/* Nested Replies (대댓글 목록) */}
                            {replies.length > 0 && (
                              <div style={{
                                marginLeft: '38px',
                                marginTop: '10px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '12px',
                                borderLeft: '2px solid #F1F5F9',
                                paddingLeft: '14px'
                              }}>
                                {replies.map((reply: any) => {
                                  const myReply = isMyComment(reply);
                                  const replyAvatar = reply.avatar || petOptions?.find((p: any) => isSameDogName(p.name, reply.author))?.avatar || getDefaultDogAvatar(reply.author);

                                  return (
                                    <div key={reply.id} style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                                      <img
                                        src={replyAvatar}
                                        alt={reply.author}
                                        style={{
                                          width: '28px',
                                          height: '28px',
                                          borderRadius: '50%',
                                          objectFit: 'cover',
                                          background: '#F1F5F9',
                                          flexShrink: 0,
                                          border: '1px solid #E2E8F0'
                                        }}
                                      />
                                      <div style={{ flex: 1, minWidth: 0 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                            <span style={{ fontWeight: 700, fontSize: '0.82rem', color: '#111' }}>{reply.author}</span>
                                            <span style={{ fontSize: '0.72rem', color: '#94A3B8' }}>{reply.createdAt || '방금 전'}</span>
                                          </div>
                                          {myReply ? (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                handleDeleteComment(activeCommentPost.id, reply.id);
                                              }}
                                              style={{
                                                background: '#F1F5F9',
                                                border: 'none',
                                                width: '24px',
                                                height: '24px',
                                                borderRadius: '50%',
                                                cursor: 'pointer',
                                                color: '#64748B',
                                                display: 'inline-flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                flexShrink: 0,
                                                transition: 'all 0.15s'
                                              }}
                                              onMouseEnter={(e) => {
                                                e.currentTarget.style.background = '#FEE2E2';
                                                e.currentTarget.style.color = '#EF4444';
                                              }}
                                              onMouseLeave={(e) => {
                                                e.currentTarget.style.background = '#F1F5F9';
                                                e.currentTarget.style.color = '#64748B';
                                              }}
                                              title={language === 'ko' ? '답글 삭제' : 'Delete'}
                                              aria-label="답글 삭제"
                                            >
                                              <X size={12} strokeWidth={2.5} />
                                            </button>
                                          ) : (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setReportTarget({
                                                  type: 'comment',
                                                  id: String(reply.id),
                                                  author: reply.author,
                                                  content: reply.text || ''
                                                });
                                              }}
                                              style={{ background: 'none', border: 'none', padding: '2px', cursor: 'pointer', color: '#CBD5E1', flexShrink: 0 }}
                                              title="답글 신고"
                                            >
                                              <Flag size={11} />
                                            </button>
                                          )}
                                        </div>

                                        <p style={{ fontSize: '0.85rem', color: '#334155', margin: '3px 0 0', lineHeight: 1.45, wordBreak: 'break-word' }}>
                                          {reply.replyToAuthor && (
                                            <span style={{ color: '#0095F6', fontWeight: 600, marginRight: '4px' }}>@{reply.replyToAuthor}</span>
                                          )}
                                          {reply.text.replace(new RegExp(`^@${reply.replyToAuthor}\\s*`, 'i'), '')}
                                        </p>

                                        {reply.image && (
                                          <div style={{ marginTop: '6px', borderRadius: '10px', overflow: 'hidden', maxWidth: '140px', maxHeight: '140px', border: '1px solid #E2E8F0' }}>
                                            <img src={reply.image} alt="Reply attachment" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                                          </div>
                                        )}

                                        <button
                                          type="button"
                                          onClick={() => handleStartReply(c)}
                                          style={{
                                            background: 'none',
                                            border: 'none',
                                            padding: 0,
                                            marginTop: '4px',
                                            fontSize: '0.74rem',
                                            fontWeight: 600,
                                            color: '#64748B',
                                            cursor: 'pointer'
                                          }}
                                        >
                                          {language === 'ko' ? '답글 달기' : language === 'ja' ? '返信' : 'Reply'}
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              {/* Bottom Interaction Bar */}
              <div style={{ borderTop: '1px solid #F1F5F9', background: '#FFFFFF' }}>
                {/* Quick Emojis Row (❤️ 🙌 👏 😍 😮 😂) */}
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '10px 18px 6px'
                  }}
                >
                  {['❤️', '🙌', '🔥', '👏', '😢', '😍', '😮', '😂'].map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => setModalCommentInput((prev) => prev + emoji)}
                      style={{
                        background: 'none',
                        border: 'none',
                        fontSize: '1.45rem',
                        cursor: 'pointer',
                        padding: '2px',
                        transition: 'transform 0.15s'
                      }}
                      onMouseDown={(e) => (e.currentTarget.style.transform = 'scale(1.25)')}
                      onMouseUp={(e) => (e.currentTarget.style.transform = 'scale(1)')}
                      onMouseEnter={(e) => (e.currentTarget.style.transform = 'scale(1.18)')}
                      onMouseLeave={(e) => (e.currentTarget.style.transform = 'scale(1)')}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>

                {/* Hidden File Input for Image Attachment */}
                <input
                  type="file"
                  ref={commentImageInputRef}
                  onChange={handleCommentImageSelect}
                  accept="image/*"
                  style={{ display: 'none' }}
                />

                {/* Attached Image Preview */}
                {modalCommentImage && (
                  <div style={{ padding: '4px 16px 8px', display: 'flex', alignItems: 'center' }}>
                    <div style={{ position: 'relative', display: 'inline-block' }}>
                      <img
                        src={modalCommentImage}
                        alt="Preview"
                        style={{ width: '56px', height: '56px', borderRadius: '10px', objectFit: 'cover', border: '1px solid #ffb320', boxShadow: '0 2px 6px rgba(0,0,0,0.1)' }}
                      />
                      <button
                        type="button"
                        onClick={() => setModalCommentImage(null)}
                        style={{
                          position: 'absolute',
                          top: '-6px',
                          right: '-6px',
                          width: '20px',
                          height: '20px',
                          borderRadius: '50%',
                          background: '#111',
                          color: '#FFFFFF',
                          border: 'none',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          cursor: 'pointer'
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                )}

                {/* Replying Banner */}
                {replyingToComment && (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 16px',
                    background: '#F8FAFC',
                    borderTop: '1px solid #E2E8F0',
                    fontSize: '0.82rem',
                    color: '#475569'
                  }}>
                    <span>
                      <strong style={{ color: '#0095F6' }}>@{replyingToComment.author}</strong> 님에게 답글 작성 중
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setReplyingToComment(null);
                        if (modalCommentInput.startsWith(`@${replyingToComment.author}`)) {
                          setModalCommentInput('');
                        }
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: '2px',
                        cursor: 'pointer',
                        color: '#94A3B8',
                        display: 'flex',
                        alignItems: 'center'
                      }}
                      title="답글 취소"
                    >
                      <X size={15} />
                    </button>
                  </div>
                )}

                {/* Multi-Pet Selector Chips (반려견이 2마리 이상일 때 표시) */}
                {petOptions.length > 1 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 16px 6px', overflowX: 'auto' }}>

                    {petOptions.map(pet => {
                      const isSelected = (currentCommentPet.id === pet.id || currentCommentPet.name === pet.name);
                      return (
                        <button
                          className={`badge-name ${isSelected ? 'active' : ''}`}
                          key={pet.id}
                          type="button"
                          onClick={() => setSelectedCommentPetId(pet.id)}
                        >
                          <img src={pet.avatar} alt={pet.name} style={{ width: '16px', height: '16px', borderRadius: '50%', objectFit: 'cover' }} />
                          <span>{pet.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Input Form */}
                <form
                  onSubmit={handleModalSubmitComment}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    padding: '8px 16px 24px',
                    background: '#FFFFFF'
                  }}
                >
                  <img
                    src={currentCommentPet?.avatar || getDefaultDogAvatar()}
                    alt={currentCommentPet?.name || 'User'}
                    style={{
                      width: '38px',
                      height: '38px',
                      borderRadius: '50%',
                      objectFit: 'cover',
                      flexShrink: 0,
                      border: '1.5px solid #38c5b7'
                    }}
                    title={`${currentCommentPet?.name || 'User'} 프로필`}
                  />
                  <div
                    style={{
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      background: '#FFFFFF',
                      border: '1.5px solid #E2E8F0',
                      borderRadius: '24px',
                      padding: '4px 12px 4px 16px',
                      boxShadow: '0 2px 6px rgba(0,0,0,0.02)'
                    }}
                  >
                    <input
                      ref={commentInputRef}
                      type="text"
                      placeholder={replyingToComment ? `@${replyingToComment.author} 님에게 답글 달기...` : (t.feed?.commentPlaceholder || (language === 'ko' ? '댓글 달기...' : language === 'ja' ? 'コメントを追加...' : 'Add a comment...'))}
                      value={modalCommentInput}
                      onChange={(e) => setModalCommentInput(e.target.value)}
                      disabled={isSubmittingComment}
                      style={{
                        flex: 1,
                        border: 'none',
                        background: 'transparent',
                        outline: 'none',
                        fontSize: '0.92rem',
                        color: '#111',
                        padding: '6px 0',
                        opacity: isSubmittingComment ? 0.6 : 1
                      }}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: '6px' }}>
                      <button
                        type="button"
                        onClick={() => commentImageInputRef.current?.click()}
                        disabled={isSubmittingComment}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#111',
                          cursor: isSubmittingComment ? 'not-allowed' : 'pointer',
                          padding: '2px',
                          display: 'flex',
                          alignItems: 'center',
                          opacity: isSubmittingComment ? 0.5 : 1
                        }}
                        title={language === 'ko' ? '갤러리에서 사진 첨부' : language === 'ja' ? '写真を追加' : 'Attach photo'}
                      >
                        <ImageIcon size={22} strokeWidth={2} />
                      </button>
                      {(modalCommentInput.trim() || modalCommentImage) && (
                        <button
                          type="submit"
                          disabled={isSubmittingComment}
                          style={{
                            background: '#38c5b7',
                            color: '#FFFFFF',
                            border: 'none',
                            borderRadius: '50%',
                            width: '28px',
                            height: '28px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: isSubmittingComment ? 'not-allowed' : 'pointer',
                            opacity: isSubmittingComment ? 0.6 : 1,
                            marginLeft: '2px',
                            boxShadow: '0 2px 8px rgba(56, 197, 183, 0.4)'
                          }}
                        >
                          <Send size={13} style={{ marginLeft: '1px' }} />
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              </div>
            </div>
          </div>
        )
      }

      {/* Floating Toast Message */}
      {
        toastMessage && (
          <div style={{
            position: 'fixed', bottom: '85px', left: '50%', transform: 'translateX(-50%)',
            background: 'rgba(255, 255, 255, 0.95)', border: '1px solid #FF9E58', borderRadius: '12px',
            padding: '10px 18px', color: '#333', fontSize: '0.8rem', fontWeight: 800,
            boxShadow: '0 8px 30px rgba(0,0,0,0.1)', display: 'flex', alignItems: 'center', gap: '8px',
            zIndex: 4000, whiteSpace: 'nowrap'
          }}>
            <Sparkles size={16} color="#FF9E58" />
            <span>{toastMessage}</span>
          </div>
        )
      }

      {/* Root-Level Feed Post Bottom Sheet Menu (다운로드, SNS, 수정, 삭제) */}
      {activeFeedMenuId && (() => {
        const post = feedPosts.find(p => String(p.id) === String(activeFeedMenuId));
        if (!post) return null;
        return (
          <>
            <div
              className="snaps-feed-dropdown-backdrop"
              onClick={(e) => {
                e.stopPropagation();
                setActiveFeedMenuId(null);
              }}
            />
            <div
              className="snaps-feed-dropdown-menu"
              onClick={(e) => e.stopPropagation()}
            >
              {/* 상단 닫기 바 버튼 */}
              <button
                type="button"
                className="snaps-feed-menu-close-bar-btn"
                onClick={() => setActiveFeedMenuId(null)}
                aria-label={language === 'ko' ? '닫기' : language === 'ja' ? '閉じる' : 'Close'}
                title={language === 'ko' ? '닫기' : language === 'ja' ? '閉じる' : 'Close'}
              >
                <span className="snaps-feed-menu-close-bar" />
              </button>

              {/* 다운로드 */}
              <div className="snaps-feed-menu-group">
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostDownload(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle download">
                    <Download size={18} />
                  </div>
                  <span>{t.share?.download || (language === 'ko' ? '다운로드' : language === 'ja' ? 'ダウンロード' : 'Download')}</span>
                </button>
              </div>

              {/* SNS 공유 */}
              <div className="snaps-feed-menu-group">
                {/* Instagram */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareInstagram(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle instagram">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="2" y="2" width="20" height="20" rx="5" ry="5"></rect>
                      <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"></path>
                      <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"></line>
                    </svg>
                  </div>
                  <span>Instagram</span>
                </button>

                {/* TikTok */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareTikTok(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle tiktok">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="#fff">
                      <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.29 0 .58.04.85.12V9.4a6.33 6.33 0 0 0-.85-.06A6.34 6.34 0 0 0 3.14 15.7a6.34 6.34 0 0 0 9.06 5.67V12.1a8.16 8.16 0 0 0 5.14 1.83v-3.47a4.85 4.85 0 0 1-2.25-.77 4.8 4.8 0 0 1-1.5-1.92z" />
                    </svg>
                  </div>
                  <span>TikTok</span>
                </button>

                {/* YouTube */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareYouTube(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle youtube">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="#fff">
                      <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.5 12 3.5 12 3.5s-7.505 0-9.377.55a3.016 3.016 0 0 0-2.122 2.136C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.55 9.376.55 9.376.55s7.505 0 9.377-.55a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
                    </svg>
                  </div>
                  <span>YouTube</span>
                </button>

                {/* 링크복사 */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handleCopyPostLink(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle link">
                    <Link2 size={18} />
                  </div>
                  <span>{language === 'ko' ? '링크복사' : language === 'ja' ? 'リンクをコピー' : 'Copy Link'}</span>
                </button>

                {/* 왓츠앱 */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareWhatsApp(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle whatsapp">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="#fff">
                      <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.886-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" />
                    </svg>
                  </div>
                  <span>{language === 'ko' ? '왓츠앱' : 'WhatsApp'}</span>
                </button>

                {/* 메세지 */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareMessage(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle message">
                    <MessageSquare size={16} fill="#fff" strokeWidth={1} />
                  </div>
                  <span>{language === 'ko' ? '메세지' : language === 'ja' ? 'メッセージ' : 'Messages'}</span>
                </button>

                {/* 더 보기 */}
                <button
                  type="button"
                  className="snaps-feed-menu-item"
                  onClick={() => {
                    setActiveFeedMenuId(null);
                    handlePostShareMore(post);
                  }}
                >
                  <div className="snaps-menu-icon-circle more">
                    <Send size={18} />
                  </div>
                  <span>{t.share?.more || (language === 'ko' ? '더 보기' : language === 'ja' ? 'その他' : 'More')}</span>
                </button>
              </div>

              {/* 수정 / 삭제 혹은 신고 (내 글일 때만 수정/삭제) */}
              {checkIsMyPost(post) ? (
                <div className="snaps-feed-menu-group">
                  <button
                    type="button"
                    className="snaps-feed-menu-item"
                    onClick={() => {
                      setActiveFeedMenuId(null);
                      setEditingPost({ ...post });
                      setEditText(post.recentThought || '');
                    }}
                  >
                    <div className="snaps-menu-icon-circle edit">
                      <Edit3 size={18} />
                    </div>
                    <span>{t.snaps?.editPost || (language === 'ko' ? '수정' : language === 'ja' ? '編集' : 'Edit')}</span>
                  </button>
                  <button
                    type="button"
                    className="snaps-feed-menu-item delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setActiveFeedMenuId(null);
                      handleDeletePost(post.id);
                    }}
                  >
                    <div className="snaps-menu-icon-circle delete">
                      <Trash2 size={18} />
                    </div>
                    <span>{t.snaps?.deletePost || (language === 'ko' ? '삭제' : language === 'ja' ? '削除' : 'Delete')}</span>
                  </button>
                </div>
              ) : (
                <div className="snaps-feed-menu-group">
                  <button
                    type="button"
                    className="snaps-feed-menu-item"
                    onClick={() => {
                      setActiveFeedMenuId(null);
                      setReportTarget({
                        type: 'post',
                        id: String(post.id),
                        author: post.name || post.ownerName || 'unknown',
                        content: post.recentThought || ''
                      });
                    }}
                  >
                    <div className="snaps-menu-icon-circle" style={{ background: '#FEE2E2', color: '#EF4444' }}>
                      <Flag size={18} color="#EF4444" />
                    </div>
                    <span style={{ color: '#EF4444' }}>{language === 'ko' ? '게시글 신고' : language === 'ja' ? '投稿を通報' : 'Report Post'}</span>
                  </button>
                </div>
              )}
            </div>
          </>
        );
      })()}

      {/* Report Modal */}
      <ReportModal
        target={reportTarget}
        onClose={() => setReportTarget(null)}
      />
    </div >
  );
};

export const FeedView = SnapsView;
export default SnapsView;

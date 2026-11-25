import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useUIStore } from '../../store/useUIStore';

export const ProfileModal: React.FC = () => {
  const { isProfileOpen, setProfileOpen, profile, updateProfile } = useUIStore();
  const [name, setName] = useState(profile.name);
  const [bio, setBio] = useState(profile.bio);
  const [avatarUrl, setAvatarUrl] = useState(profile.avatarUrl);
  const avatarInputRef = useRef<HTMLInputElement>(null);

  // Re-sync draft fields whenever the modal re-opens so cancelled edits never linger.
  useEffect(() => {
    if (!isProfileOpen) return;
    setName(profile.name);
    setBio(profile.bio);
    setAvatarUrl(profile.avatarUrl);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setProfileOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isProfileOpen, profile.name, profile.bio, profile.avatarUrl, setProfileOpen]);

  const handleSave = () => {
    updateProfile({ name, bio, avatarUrl });
    setProfileOpen(false);
  };

  const handleAvatarSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    if (file.size > 2 * 1024 * 1024) return;
    const reader = new FileReader();
    reader.onload = () => setAvatarUrl(String(reader.result || profile.avatarUrl));
    reader.readAsDataURL(file);
    event.target.value = '';
  };

  return (
    <AnimatePresence>
      {isProfileOpen && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center font-body">
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setProfileOpen(false)}
            className="absolute inset-0 bg-slate-900/25 backdrop-blur-sm"
          />

          {/* Modal Container */}
          <motion.div
            initial={{ opacity: 0, scale: 0.95, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            className="liquid-glass-extreme rounded-3xl w-[min(420px,92vw)] flex flex-col overflow-hidden shadow-2xl relative z-50 border border-white/80"
          >
            <header className="px-6 py-4 border-b border-white/60 flex justify-between items-center bg-white/40">
              <h2 className="text-base font-semibold text-slate-800">编辑个人资料</h2>
              <button
                onClick={() => setProfileOpen(false)}
                className="w-7 h-7 rounded-full bg-white/60 hover:bg-white text-slate-600 flex items-center justify-center transition-colors cursor-pointer ios-spring-press"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </header>

            <div className="p-6 flex flex-col gap-4">
              <div className="flex flex-col items-center gap-2">
                <div className="w-16 h-16 rounded-full overflow-hidden border-2 border-white shadow-sm ring-2 ring-blue-500/20">
                  <img
                    src={avatarUrl}
                    alt="User Avatar"
                    className="w-full h-full object-cover"
                  />
                </div>
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleAvatarSelected}
                  className="hidden"
                />
                <button
                  onClick={() => avatarInputRef.current?.click()}
                  className="text-xs text-blue-600 font-medium cursor-pointer hover:underline"
                >
                  更换头像
                </button>
                <span className="text-[10px] text-slate-400">支持 PNG / JPG，最大 2MB</span>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-semibold text-slate-600">
                  姓名 / 昵称
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-white/60 border border-white/80 rounded-xl px-3.5 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-semibold text-slate-600">
                  个性签名
                </label>
                <textarea
                  rows={2}
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  className="w-full bg-white/60 border border-white/80 rounded-xl px-3.5 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30 resize-none"
                />
              </div>
            </div>

            <div className="px-6 py-3.5 border-t border-white/60 bg-white/30 flex justify-end gap-2.5">
              <button
                onClick={() => setProfileOpen(false)}
                className="px-4 py-1.5 rounded-xl text-xs font-medium text-slate-600 hover:bg-white/60 transition-colors cursor-pointer ios-spring-press-subtle"
              >
                取消
              </button>
              <button
                onClick={handleSave}
                className="px-4 py-1.5 rounded-xl text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-all cursor-pointer ios-spring-button"
              >
                保存修改
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};

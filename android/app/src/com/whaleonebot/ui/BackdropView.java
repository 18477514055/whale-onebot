package com.whaleonebot.ui;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.ImageDecoder;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.SurfaceTexture;
import android.graphics.drawable.AnimatedImageDrawable;
import android.graphics.drawable.Drawable;
import android.media.MediaPlayer;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;

import java.io.File;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;

/**
 * 背景层容器：整个 App 的最底层，切页时**不重建**。
 *
 * <p>支持：
 * <ul>
 *   <li>默认 6 套主题三档斜向渐变 + 信号色光晕；</li>
 *   <li>静图（JPG/PNG/WebP）与动图（GIF / Animated WebP，API 28 原生 ImageDecoder + AnimatedImageDrawable）；</li>
 *   <li>静音循环视频（MP4/WebM，TextureView + MediaPlayer + CENTER_CROP 不变形矩阵）；</li>
 *   <li>可调遮罩压暗层（替代原先写死 86%–90% 几乎盖死壁纸的固定遮罩）与切后台自动暂停省电。</li>
 * </ul>
 */
final class BackdropView extends FrameLayout implements TextureView.SurfaceTextureListener {

    private final ThemeStore store;
    private final GradientLayer gradientLayer;
    private final ImageView imageLayer;
    private final TextureView videoLayer;
    private final View scrimLayer;

    private Theme theme;
    private AnimatedImageDrawable animatedDrawable;
    private MediaPlayer mediaPlayer;
    private Surface videoSurface;
    private int videoW = 0;
    private int videoH = 0;
    private boolean pausedByLifecycle = false;
    private int loadToken = 0;

    BackdropView(Context c, ThemeStore store, Theme theme) {
        super(c);
        this.store = store;
        this.theme = theme;

        gradientLayer = new GradientLayer(c);
        addView(gradientLayer, new LayoutParams(MATCH_PARENT, MATCH_PARENT));

        imageLayer = new ImageView(c);
        imageLayer.setScaleType(ImageView.ScaleType.CENTER_CROP);
        imageLayer.setVisibility(View.GONE);
        addView(imageLayer, new LayoutParams(MATCH_PARENT, MATCH_PARENT));

        videoLayer = new TextureView(c);
        videoLayer.setSurfaceTextureListener(this);
        videoLayer.setVisibility(View.GONE);
        addView(videoLayer, new LayoutParams(MATCH_PARENT, MATCH_PARENT));

        scrimLayer = new View(c);
        scrimLayer.setVisibility(View.GONE);
        addView(scrimLayer, new LayoutParams(MATCH_PARENT, MATCH_PARENT));

        applyScrim();
        reloadMedia();
    }

    void applyTheme(Theme t) {
        theme = t;
        gradientLayer.rebuildAndDraw();
        applyScrim();
    }

    void applyScrim() {
        if (!store.hasCustomBg()) {
            scrimLayer.setVisibility(View.GONE);
            return;
        }
        scrimLayer.setVisibility(View.VISIBLE);
        int baseColor = theme.dark ? (theme.g0 & 0x00FFFFFF) : (theme.g1 & 0x00FFFFFF);
        int alpha = Math.round(store.bgOverlayOpacity() * 255f / 100f);
        scrimLayer.setBackgroundColor((alpha << 24) | baseColor);
    }

    /** 自定义背景更换、清除、或透明度/暂停状态变更后调用。 */
    void invalidateBackground() {
        applyScrim();
        reloadMedia();
    }

    void syncMotionState() {
        boolean shouldPause = pausedByLifecycle || store.bgMotionPaused();
        if (animatedDrawable != null) {
            if (shouldPause) animatedDrawable.stop();
            else animatedDrawable.start();
        }
        if (mediaPlayer != null) {
            try {
                if (shouldPause && mediaPlayer.isPlaying()) mediaPlayer.pause();
                else if (!shouldPause && !mediaPlayer.isPlaying()) mediaPlayer.start();
            } catch (Throwable ignored) {}
        }
    }

    void onHostPause() {
        pausedByLifecycle = true;
        syncMotionState();
    }

    void onHostResume() {
        pausedByLifecycle = false;
        syncMotionState();
    }

    void onHostDestroy() {
        releaseVideo();
        stopAnimated();
        imageLayer.setImageDrawable(null);
    }

    private void stopAnimated() {
        if (animatedDrawable != null) {
            try { animatedDrawable.stop(); } catch (Throwable ignored) {}
            animatedDrawable = null;
        }
    }

    private void releaseVideo() {
        if (mediaPlayer != null) {
            try { mediaPlayer.stop(); } catch (Throwable ignored) {}
            try { mediaPlayer.release(); } catch (Throwable ignored) {}
            mediaPlayer = null;
        }
        if (videoSurface != null) {
            try { videoSurface.release(); } catch (Throwable ignored) {}
            videoSurface = null;
        }
        videoW = 0;
        videoH = 0;
    }

    private void reloadMedia() {
        final int token = ++loadToken;
        if (!store.hasCustomBg()) {
            releaseVideo();
            stopAnimated();
            imageLayer.setImageDrawable(null);
            imageLayer.setVisibility(View.GONE);
            videoLayer.setVisibility(View.GONE);
            scrimLayer.setVisibility(View.GONE);
            return;
        }
        final File file = store.bgFile();
        final String kind = store.bgKind();
        applyScrim();

        if (ThemeStore.BG_VIDEO.equals(kind)) {
            stopAnimated();
            imageLayer.setImageDrawable(null);
            imageLayer.setVisibility(View.GONE);
            videoLayer.setVisibility(View.VISIBLE);
            if (videoLayer.isAvailable()) {
                startVideo(file, videoLayer.getSurfaceTexture());
            }
            return;
        }

        // 静态图或动图（GIF / Animated WebP）：后台线程使用 API 28 ImageDecoder 解码
        releaseVideo();
        videoLayer.setVisibility(View.GONE);
        imageLayer.setVisibility(View.VISIBLE);
        new Thread(() -> {
            Drawable decoded = null;
            try {
                ImageDecoder.Source src = ImageDecoder.createSource(file);
                decoded = ImageDecoder.decodeDrawable(src, (decoder, info, s) -> {
                    int w = info.getSize().getWidth();
                    int h = info.getSize().getHeight();
                    int longest = Math.max(w, h);
                    if (longest > 1920) {
                        float r = 1920f / longest;
                        decoder.setTargetSize(Math.max(1, Math.round(w * r)), Math.max(1, Math.round(h * r)));
                    }
                });
            } catch (Throwable e) {
                android.util.Log.w("WhaleUi", "解码自定义背景失败", e);
            }
            final Drawable d = decoded;
            post(() -> {
                if (token != loadToken) return;
                stopAnimated();
                if (d == null) {
                    imageLayer.setImageDrawable(null);
                    imageLayer.setVisibility(View.GONE);
                    scrimLayer.setVisibility(View.GONE);
                    return;
                }
                imageLayer.setImageDrawable(d);
                if (d instanceof AnimatedImageDrawable) {
                    animatedDrawable = (AnimatedImageDrawable) d;
                    if (!pausedByLifecycle && !store.bgMotionPaused()) {
                        animatedDrawable.start();
                    }
                }
            });
        }, "bg-decode").start();
    }

    private void startVideo(File file, SurfaceTexture st) {
        releaseVideo();
        if (file == null || !file.isFile() || st == null) return;
        try {
            videoSurface = new Surface(st);
            MediaPlayer mp = new MediaPlayer();
            mp.setSurface(videoSurface);
            mp.setDataSource(file.getAbsolutePath());
            mp.setVolume(0f, 0f);
            mp.setLooping(true);
            mp.setOnVideoSizeChangedListener((p, w, h) -> {
                videoW = w;
                videoH = h;
                applyCenterCropTransform(videoLayer.getWidth(), videoLayer.getHeight());
            });
            mp.setOnPreparedListener(p -> {
                videoW = p.getVideoWidth();
                videoH = p.getVideoHeight();
                applyCenterCropTransform(videoLayer.getWidth(), videoLayer.getHeight());
                if (!pausedByLifecycle && !store.bgMotionPaused()) {
                    try { p.start(); } catch (Throwable ignored) {}
                }
            });
            mp.setOnErrorListener((p, what, extra) -> {
                android.util.Log.w("WhaleUi", "视频壁纸播放失败 what=" + what + " extra=" + extra);
                post(() -> {
                    releaseVideo();
                    videoLayer.setVisibility(View.GONE);
                    scrimLayer.setVisibility(View.GONE);
                });
                return true;
            });
            mediaPlayer = mp;
            mp.prepareAsync();
        } catch (Throwable e) {
            android.util.Log.w("WhaleUi", "初始化视频壁纸失败", e);
            releaseVideo();
            videoLayer.setVisibility(View.GONE);
        }
    }

    private void applyCenterCropTransform(int viewW, int viewH) {
        if (viewW <= 0 || viewH <= 0 || videoW <= 0 || videoH <= 0) return;
        float sx = (float) viewW / videoW;
        float sy = (float) viewH / videoH;
        float scale = Math.max(sx, sy);
        float scaledW = videoW * scale;
        float scaledH = videoH * scale;
        Matrix m = new Matrix();
        m.setScale(scaledW / viewW, scaledH / viewH, viewW / 2f, viewH / 2f);
        videoLayer.setTransform(m);
    }

    @Override
    public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
        if (store.hasCustomBg() && ThemeStore.BG_VIDEO.equals(store.bgKind())) {
            startVideo(store.bgFile(), surface);
        }
    }

    @Override
    public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
        applyCenterCropTransform(width, height);
    }

    @Override
    public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
        releaseVideo();
        return true;
    }

    @Override
    public void onSurfaceTextureUpdated(SurfaceTexture surface) {
    }

    /** 默认主题三档渐变 + 双光晕底层画布。 */
    private final class GradientLayer extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF full = new RectF();
        private Shader base;
        private Shader glowA;
        private Shader glowB;

        GradientLayer(Context c) {
            super(c);
        }

        void rebuildAndDraw() {
            rebuild();
            invalidate();
        }

        @Override
        protected void onSizeChanged(int w, int h, int oldW, int oldH) {
            super.onSizeChanged(w, h, oldW, oldH);
            rebuild();
        }

        private void rebuild() {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0 || theme == null) return;
            base = new LinearGradient(0f, 0f, w, h,
                    new int[]{theme.g0, theme.g1, theme.g2},
                    new float[]{0f, 0.55f, 1f}, Shader.TileMode.CLAMP);
            int glow1 = theme.dark ? Ui.alpha(theme.accent, 0.12f) : 0x2EFFFFFF;
            int glow2 = theme.dark ? Ui.alpha(theme.accent, 0.08f) : 0x1FFFFFFF;
            float r1 = Math.max(w, h) * 0.72f;
            glowA = new RadialGradient(w * 0.82f, h * 0.10f, r1,
                    new int[]{glow1, 0x00000000}, null, Shader.TileMode.CLAMP);
            float r2 = Math.max(w, h) * 0.60f;
            glowB = new RadialGradient(w * 0.08f, h * 0.92f, r2,
                    new int[]{glow2, 0x00000000}, null, Shader.TileMode.CLAMP);
        }

        @Override
        protected void onDraw(Canvas cv) {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) return;
            if (base == null) rebuild();
            if (base == null) return;
            full.set(0f, 0f, w, h);
            paint.setShader(base);
            cv.drawRect(full, paint);
            paint.setShader(glowA);
            cv.drawRect(full, paint);
            paint.setShader(glowB);
            cv.drawRect(full, paint);
            paint.setShader(null);
        }
    }
}

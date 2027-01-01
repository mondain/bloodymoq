// The thinnest useful wrapper over libavcodec: packets in, frames out. It exists because
// AVCodecContext and AVFrame are structs whose layout changes between FFmpeg releases, so only C
// compiled against the installed headers can read them. No other FFmpeg library is involved.

#include <libavcodec/avcodec.h>
#include <libavutil/mem.h>
#include <limits.h>
#include <string.h>

// Mirrored by CPicture and CSound in src/media/codec.blood.
struct bv_picture {
    uint64_t frame;
    uint64_t planes[3];
    int32_t strides[3];
    int32_t width, height;
    int32_t aspect_num, aspect_den;
    int32_t semi_planar;
    int32_t full_range;
    int64_t pts;
};

struct bv_sound {
    int64_t pts;
    int32_t rate, channels, frames;
};

enum { NONE = 0, READY = 1, BROKEN = -1, FORMAT = -2 };

static AVCodecContext *context(uint64_t decoder) { return (AVCodecContext *)(uintptr_t)decoder; }

void bv_close(uint64_t decoder) {
    AVCodecContext *c = context(decoder);
    avcodec_free_context(&c);
}

uint64_t bv_open(int32_t audio, const uint8_t *config, size_t len) {
    const AVCodec *codec = avcodec_find_decoder(audio ? AV_CODEC_ID_AAC : AV_CODEC_ID_H264);
    // Video may carry its configuration in the stream; sound cannot.
    if (!codec || (audio && len == 0) || len > INT_MAX - AV_INPUT_BUFFER_PADDING_SIZE) return 0;
    AVCodecContext *c = avcodec_alloc_context3(codec);
    if (!c) return 0;
    if (len > 0) {
        c->extradata = av_mallocz(len + AV_INPUT_BUFFER_PADDING_SIZE);
        if (!c->extradata) goto fail;
        memcpy(c->extradata, config, len);
        c->extradata_size = (int)len;
    }
    // Slice threads only: frame threads would hold back one picture per thread, which is latency.
    c->thread_type = FF_THREAD_SLICE;
    c->thread_count = audio ? 1 : 0;
    // Without this a broken avcC is only logged, and every packet after it fails.
    c->err_recognition = AV_EF_EXPLODE;
    if (avcodec_open2(c, codec, NULL) < 0) goto fail;
    c->err_recognition = 0;
    return (uint64_t)(uintptr_t)c;
fail:
    avcodec_free_context(&c);
    return 0;
}

int32_t bv_send(uint64_t decoder, const uint8_t *data, size_t len, int64_t pts) {
    AVPacket *p = av_packet_alloc();
    if (!p || len > INT_MAX - AV_INPUT_BUFFER_PADDING_SIZE || av_new_packet(p, (int)len) < 0) {
        av_packet_free(&p);
        return BROKEN;
    }
    memcpy(p->data, data, len);
    p->pts = pts;
    int ret = avcodec_send_packet(context(decoder), p);
    av_packet_free(&p);
    return ret < 0 ? BROKEN : 0;
}

void bv_flush(uint64_t decoder) { avcodec_send_packet(context(decoder), NULL); }

// The next frame, or NULL with `why` set. Damaged input yields no frame rather than an error.
static AVFrame *receive(uint64_t decoder, int32_t *why) {
    AVFrame *f = av_frame_alloc();
    *why = BROKEN;
    if (!f) return NULL;
    int ret = avcodec_receive_frame(context(decoder), f);
    if (ret >= 0) return f;
    av_frame_free(&f);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF || ret == AVERROR_INVALIDDATA) *why = NONE;
    return NULL;
}

int32_t bv_picture(uint64_t decoder, struct bv_picture *out) {
    int32_t why;
    AVFrame *f = receive(decoder, &why);
    if (!f) return why;
    int planar = f->format == AV_PIX_FMT_YUV420P || f->format == AV_PIX_FMT_YUVJ420P;
    if (!planar && f->format != AV_PIX_FMT_NV12) {
        av_frame_free(&f);
        return FORMAT;
    }
    *out = (struct bv_picture){
        .frame = (uint64_t)(uintptr_t)f,
        .width = f->width,
        .height = f->height,
        .aspect_num = f->sample_aspect_ratio.num,
        .aspect_den = f->sample_aspect_ratio.den,
        .semi_planar = !planar,
        .full_range = f->color_range == AVCOL_RANGE_JPEG || f->format == AV_PIX_FMT_YUVJ420P,
        .pts = f->best_effort_timestamp,
    };
    for (int i = 0; i < 3; i++) {
        out->planes[i] = (uint64_t)(uintptr_t)f->data[i];
        out->strides[i] = f->linesize[i];
    }
    return READY;
}

// Copies the brightness of each pixel, row after row without the padding. Returns how many bytes
// that took, or 0 if there is no room for it.
size_t bv_luma(uint64_t frame, uint8_t *out, size_t room) {
    const AVFrame *f = (const AVFrame *)(uintptr_t)frame;
    size_t width = (size_t)f->width, height = (size_t)f->height;
    if (width == 0 || height > room / width) return 0;
    for (size_t y = 0; y < height; y++)
        memcpy(out + y * width, f->data[0] + (ptrdiff_t)y * f->linesize[0], width);
    return width * height;
}

void bv_release(uint64_t frame) {
    AVFrame *f = (AVFrame *)(uintptr_t)frame;
    av_frame_free(&f);
}

// Interleaves into `samples`, which holds `room` floats.
int32_t bv_sound(uint64_t decoder, float *samples, size_t room, struct bv_sound *out) {
    int32_t why;
    AVFrame *f = receive(decoder, &why);
    if (!f) return why;
    int channels = f->ch_layout.nb_channels;
    if (f->format != AV_SAMPLE_FMT_FLTP || channels < 1 ||
        (size_t)f->nb_samples > room / (size_t)channels) {
        av_frame_free(&f);
        return FORMAT;
    }
    for (int c = 0; c < channels; c++) {
        const float *in = (const float *)f->extended_data[c];
        for (int i = 0; i < f->nb_samples; i++) samples[i * channels + c] = in[i];
    }
    *out = (struct bv_sound){ .pts = f->best_effort_timestamp, .rate = f->sample_rate,
                              .channels = channels, .frames = f->nb_samples };
    av_frame_free(&f);
    return READY;
}

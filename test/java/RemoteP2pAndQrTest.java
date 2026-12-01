import com.whaleonebot.remote.MqttSignaling;
import com.whaleonebot.remote.NostrRelayChannel;
import com.whaleonebot.remote.NostrSignaling;
import com.whaleonebot.remote.QrDecoder;
import com.whaleonebot.remote.RemoteCrypto;
import com.whaleonebot.remote.RemoteStore;
import com.whaleonebot.remote.RemoteTransport;
import com.whaleonebot.remote.StunClient;
import com.whaleonebot.ui.BotRegistry;

import io.nayuki.qrcodegen.QrCode;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.atomic.AtomicReference;

/**
 * [layer: shell-android] 纯 JVM 端到端单元测试：
 * 覆盖密码学、BIP-340 Schnorr、Nostr 密文信标、STUN RFC 5389、60 秒单次配对防重放、
 * TCP + UDP 打洞可靠加密会话、RPC 与流式文件 SHA-256 校验、以及纯 Java QR 解码器全链路闭环。
 */
public final class RemoteP2pAndQrTest {

    private static int passed = 0;

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        passed++;
    }

    public static void main(String[] args) throws Exception {
        testBip340SchnorrAndNostr();
        testStunCodec();
        testPairingUriAndQrRoundTrip();
        testTcpHandshakeSingleUseRevokeAndStreaming();
        testUdpReliableChannel();
        testNostrRelayChannelEndToEnd();
        testMqttSignalingAndRelayChannelEndToEnd();
        testBotRegistryRemoteProjectionIsolation();
        System.out.println("RemoteP2pAndQrTest: " + passed + " checks PASS");
    }

    private static void testBip340SchnorrAndNostr() {
        // BIP-340 官方测试向量 #0（sk = 3）
        byte[] sk = RemoteCrypto.unhex("0000000000000000000000000000000000000000000000000000000000000003");
        byte[] msg = RemoteCrypto.unhex("0000000000000000000000000000000000000000000000000000000000000000");
        byte[] aux = RemoteCrypto.unhex("0000000000000000000000000000000000000000000000000000000000000000");
        byte[] pub = RemoteCrypto.schnorrPubKey(sk);
        check("f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"
                .equals(RemoteCrypto.hex(pub)), "BIP-340 vector 0 pubkey");
        byte[] sig = RemoteCrypto.schnorrSign(sk, msg, aux);
        check("e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0"
                .equals(RemoteCrypto.hex(sig)), "BIP-340 vector 0 signature");
        check(RemoteCrypto.schnorrVerify(pub, msg, sig), "BIP-340 verify valid");
        sig[0] ^= 1;
        check(!RemoteCrypto.schnorrVerify(pub, msg, sig), "BIP-340 reject tampered");

        // Nostr 密文信标端到端验证
        byte[] shared = RemoteCrypto.randomBytes(32);
        String topic = RemoteCrypto.deriveSignalTopic(shared);
        check(topic.length() == 64, "derived topic is 64-hex");
        String beacon = "{\"role\":\"host\",\"lan\":\"192.168.1.9:41988\",\"stun\":\"1.2.3.4:5555\"}";
        String ev = NostrSignaling.buildSignedEventJson(sk, topic, shared, beacon, 1730000000L);
        check(!ev.contains("192.168.1.9"), "nostr event must not leak plaintext IP");
        String dec = NostrSignaling.verifyAndDecryptEvent(ev, shared);
        check(beacon.equals(dec), "nostr event verify+decrypt roundtrip");
        check(NostrSignaling.verifyAndDecryptEvent(ev, RemoteCrypto.randomBytes(32)) == null, "wrong key rejected");
    }

    private static void testStunCodec() {
        byte[] tx = RemoteCrypto.randomBytes(12);
        byte[] req = StunClient.buildBindingRequest(tx);
        check(req.length == 20, "STUN request 20 bytes");
        byte[] resp = StunClient.encodeTestResponse(tx, new byte[]{(byte) 183, 2, (byte) 199, 44}, 54321);
        StunClient.Endpoint ep = StunClient.parseBindingResponse(resp, resp.length, tx, "test");
        check(ep != null && "183.2.199.44".equals(ep.host) && ep.port == 54321, "STUN XOR-MAPPED parse");
        check(StunClient.parseBindingResponse(resp, resp.length, RemoteCrypto.randomBytes(12), "test") == null,
                "STUN wrong txId rejected");
    }

    private static void testPairingUriAndQrRoundTrip() throws Exception {
        File tmp = Files.createTempDirectory("whale-remote-qr-").toFile();
        RemoteStore store = new RemoteStore(tmp, "Redmi Note 12 Turbo");
        RemoteStore.LocalIdentity id = store.identity();
        RemoteStore.PairingTicket tk = store.issuePairingTicket(1_000_000L);
        RemoteCrypto.PairPayload payload = new RemoteCrypto.PairPayload(
                id.deviceId, id.deviceName, id.publicKeyB64, tk.secretB64,
                "192.168.31.88:41988", "[2409:8a00::1]:41988", "120.23.45.67:49123",
                NostrSignaling.DEFAULT_RELAYS, tk.expiresAt
        );
        String uri = payload.toUri();
        // 紧凑 URI 显著缩减长度，验证压缩公钥与省略默认中继后仍能完整还原
        check(uri.length() < 220, "compact QR URI length < 220 (actual=" + uri.length() + ")");
        RemoteCrypto.PairPayload parsed = RemoteCrypto.PairPayload.parse(uri);
        check(id.deviceId.equals(parsed.deviceId), "pair URI deviceId");
        check(id.publicKeyB64.equals(parsed.pubKeyB64), "pair URI decompressed pubkey exact match");
        check("Redmi Note 12 Tu".equals(parsed.deviceName) || "Redmi Note 12 Turbo".equals(parsed.deviceName), "pair URI deviceName");
        check("192.168.31.88:41988".equals(parsed.lanEndpoint), "pair URI LAN");
        check("[2409:8a00::1]:41988".equals(parsed.ipv6Endpoint), "pair URI IPv6");
        check(parsed.relays.size() == NostrSignaling.DEFAULT_RELAYS.size(), "default relays restored automatically");
        check(!parsed.isExpired(1_179_000L) && parsed.isExpired(1_181_000L), "pair URI 180s expiry");

        // 兼容旧版完整 URI（带 pk= / id= / exp=）
        String legacyUri = "whale-pair://v1?id=" + id.deviceId + "&pk=" + id.publicKeyB64
                + "&s=" + tk.secretB64 + "&n=OldHost&lan=192.168.1.9:41988&exp=" + tk.expiresAt;
        RemoteCrypto.PairPayload parsedLegacy = RemoteCrypto.PairPayload.parse(legacyUri);
        check(id.deviceId.equals(parsedLegacy.deviceId), "legacy pair URI still parses");

        // 用 Nayuki QrCode (Ecc.LOW) 编码紧凑配对 URI，版本应降到 <= 9（此前约 Version 17）
        QrCode qr = QrCode.encodeText(uri, QrCode.Ecc.LOW);
        check(qr.version <= 9, "compact pairing QR version <= 9 (actual=" + qr.version + ", size=" + qr.size + ")");
        check(uri.equals(QrDecoder.decodeMatrix(toBoolMatrix(qr))), "QrDecoder direct matrix");

        for (int rot : new int[]{0, 90, 180}) {
            int scale = 4;
            int border = 16;
            int dim = qr.size * scale + border * 2;
            byte[] luma = renderRotatedLuma(qr, scale, border, rot);
            String decoded = QrDecoder.decodeLuma(luma, dim, dim);
            check(uri.equals(decoded), "QrDecoder decodeLuma rot=" + rot + " (ver=" + qr.version + ")");
        }

        // 真机场景压力测试：模拟 1280×720 相机拍另一台亮屏手机（暗色桌面+黑边框+屏幕斜向反光渐变+轻度模糊+9°/-12°倾斜+噪点）
        byte[] camFrame1 = renderRealisticCameraFrame(qr, 1280, 720, 7.2, 9.0);
        QrDecoder.DecodeResult camRes1 = QrDecoder.decodeLumaWithDiag(camFrame1, 1280, 720);
        check(uri.equals(camRes1.text), "QrDecoder 1280x720 dark-bezel+glare+blur+9deg tilt camera frame");

        byte[] camFrame2 = renderRealisticCameraFrame(qr, 1280, 720, 5.5, -12.0);
        QrDecoder.DecodeResult camRes2 = QrDecoder.decodeLumaWithDiag(camFrame2, 1280, 720);
        check(uri.equals(camRes2.text), "QrDecoder 1280x720 smaller-QR+-12deg tilt camera frame");
    }

    /** 构造接近真实手机拍手机的 1280×720 灰度相机帧（暗边框 + 屏幕反光渐变 + 旋转倾斜 + 3×3 镜头轻模糊 + 传感器噪点）。 */
    private static byte[] renderRealisticCameraFrame(QrCode qr, int w, int h, double modPx, double deg) {
        byte[] raw = new byte[w * h];
        // 暗色背景 + 模拟桌面杂纹
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int bg = 35 + ((x * 7 + y * 13) % 20);
                if ((x % 47 == 0) || (y % 53 == 0)) bg = 180; // 模拟干扰线条
                raw[y * w + x] = (byte) bg;
            }
        }
        double cx = w * 0.52, cy = h * 0.48;
        double rad = Math.toRadians(deg);
        double cos = Math.cos(rad), sin = Math.sin(rad);
        double half = (qr.size + 8) * modPx / 2.0; // 含 4 模块白边
        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                double dx = x - cx, dy = y - cy;
                double lx = dx * cos + dy * sin;
                double ly = -dx * sin + dy * cos;
                if (Math.abs(lx) <= half && Math.abs(ly) <= half) {
                    int mx = (int) Math.floor((lx + qr.size * modPx / 2.0) / modPx);
                    int my = (int) Math.floor((ly + qr.size * modPx / 2.0) / modPx);
                    boolean dark = mx >= 0 && mx < qr.size && my >= 0 && my < qr.size && qr.getModule(mx, my);
                    // 模拟屏幕左上到右下的反光渐变（白底 200..248，黑块 28..72）
                    int glare = (int) (((lx + half) / (2.0 * half)) * 42.0);
                    int val = dark ? (28 + glare) : (205 + glare);
                    int noise = ((x * 31 + y * 17) & 7) - 3;
                    raw[y * w + x] = (byte) Math.max(0, Math.min(255, val + noise));
                }
            }
        }
        // 施加 3×3 轻度镜头失焦模糊
        byte[] blurred = new byte[w * h];
        for (int y = 1; y < h - 1; y++) {
            for (int x = 1; x < w - 1; x++) {
                int sum = 4 * (raw[y * w + x] & 0xFF)
                        + (raw[(y - 1) * w + x] & 0xFF) + (raw[(y + 1) * w + x] & 0xFF)
                        + (raw[y * w + x - 1] & 0xFF) + (raw[y * w + x + 1] & 0xFF);
                blurred[y * w + x] = (byte) (sum / 8);
            }
        }
        return blurred;
    }

    private static boolean[][] toBoolMatrix(QrCode qr) {
        boolean[][] m = new boolean[qr.size][qr.size];
        for (int y = 0; y < qr.size; y++) {
            for (int x = 0; x < qr.size; x++) m[y][x] = qr.getModule(x, y);
        }
        return m;
    }

    private static byte[] renderRotatedLuma(QrCode qr, int scale, int border, int rotDeg) {
        int dim = qr.size * scale + border * 2;
        byte[] img = new byte[dim * dim];
        Arrays.fill(img, (byte) 245);
        for (int y = 0; y < qr.size; y++) {
            for (int x = 0; x < qr.size; x++) {
                if (!qr.getModule(x, y)) continue;
                int rx = x, ry = y;
                if (rotDeg == 90) { rx = qr.size - 1 - y; ry = x; }
                else if (rotDeg == 180) { rx = qr.size - 1 - x; ry = qr.size - 1 - y; }
                for (int dy = 0; dy < scale; dy++) {
                    for (int dx = 0; dx < scale; dx++) {
                        int px = border + rx * scale + dx;
                        int py = border + ry * scale + dy;
                        img[py * dim + px] = (byte) 18;
                    }
                }
            }
        }
        return img;
    }

    private static void testTcpHandshakeSingleUseRevokeAndStreaming() throws Exception {
        File hostDir = Files.createTempDirectory("whale-host-").toFile();
        File ctrlDir = Files.createTempDirectory("whale-ctrl-").toFile();
        final RemoteStore hostStore = new RemoteStore(hostDir, "HostPhone");
        final RemoteStore ctrlStore = new RemoteStore(ctrlDir, "CtrlPhone");
        final RemoteStore.PairingTicket tk = hostStore.issuePairingTicket();

        final AtomicReference<byte[]> uploadedBytes = new AtomicReference<byte[]>();
        final byte[] downloadPayload = new byte[150 * 1024]; // 150 KB 多分片流测试
        for (int i = 0; i < downloadPayload.length; i++) downloadPayload[i] = (byte) ((i * 31) & 0xFF);

        try (ServerSocket ss = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))) {
            final int port = ss.getLocalPort();
            Thread srvLoop = new Thread(() -> {
                while (!ss.isClosed()) {
                    try {
                        Socket s = ss.accept();
                        new Thread(() -> {
                            try {
                                RemoteStore.LocalIdentity hid = hostStore.identity();
                                RemoteTransport.handshakeAsServer(
                                        new RemoteTransport.TcpChannel(s),
                                        hid.deviceId, hid.deviceName, hid.privateKey(), hid.publicKeyBytes(),
                                        (cid, cname, cpub, tr, sig, hmac) -> hostStore.authenticateClient(
                                                cid, cname, cpub, tr, hmac, System.currentTimeMillis()),
                                        (method, params, sess) -> "{\"echo\":\"" + method + "\"}",
                                        new RemoteTransport.StreamReceiver() {
                                            @Override
                                            public void onUploadStream(String id, String meta, InputStream in, RemoteTransport.Session sess) throws Exception {
                                                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                                                byte[] b = new byte[8192];
                                                int n;
                                                while ((n = in.read(b)) > 0) bos.write(b, 0, n);
                                                uploadedBytes.set(bos.toByteArray());
                                            }
                                            @Override
                                            public void onDownloadStream(String id, String meta, OutputStream out, RemoteTransport.Session sess) throws Exception {
                                                out.write(downloadPayload);
                                            }
                                        },
                                        null
                                );
                            } catch (Throwable ignored) {
                            }
                        }).start();
                    } catch (Throwable ignored) {
                        break;
                    }
                }
            });
            srvLoop.setDaemon(true);
            srvLoop.start();

            RemoteStore.LocalIdentity cid = ctrlStore.identity();
            RemoteStore.LocalIdentity hid = hostStore.identity();

            // 1) 首次使用 60s 一次性配对密钥握手自动通过
            Socket s1 = new Socket("127.0.0.1", port);
            RemoteTransport.HandshakeResult hr1 = RemoteTransport.handshakeAsClient(
                    new RemoteTransport.TcpChannel(s1),
                    cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                    hid.deviceId, hid.publicKeyBytes(), tk.secret, null, null, null);
            check("full".equals(hr1.permission), "default permission is full");
            check(hr1.session.ping(2000) > 0, "encrypted ping RTT > 0");
            String rpcRes = hr1.session.callRpc("system.snapshot", "{}", 3000);
            check(rpcRes.contains("\"system.snapshot\""), "encrypted RPC roundtrip");

            // 2) 双向分块加密流测试（上传 + 下载 + SHA-256 校验）
            byte[] upSrc = "whale-backup-and-deb-stream-payload-test-1234567890".getBytes(StandardCharsets.UTF_8);
            String upSha = hr1.session.uploadStream("{\"kind\":\"test\"}", new ByteArrayInputStream(upSrc), upSrc.length, null);
            Thread.sleep(120);
            check(Arrays.equals(upSrc, uploadedBytes.get()), "upload stream bytes exact match");
            check(RemoteCrypto.hex(RemoteCrypto.sha256(upSrc)).equals(upSha), "upload stream sha256 match");

            ByteArrayOutputStream dnOut = new ByteArrayOutputStream();
            String dnSha = hr1.session.downloadStream("{\"kind\":\"backup_export\"}", dnOut, downloadPayload.length, 5000, null);
            check(Arrays.equals(downloadPayload, dnOut.toByteArray()), "150KB download stream exact match");
            check(RemoteCrypto.hex(RemoteCrypto.sha256(downloadPayload)).equals(dnSha), "download stream sha256 match");
            hr1.session.close();

            // 3) 同一张 60s 配对密钥已被单次销毁，二次重放必须拒绝！
            boolean replayRejected = false;
            try {
                Socket sReplay = new Socket("127.0.0.1", port);
                RemoteTransport.handshakeAsClient(
                        new RemoteTransport.TcpChannel(sReplay),
                        cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                        hid.deviceId, hid.publicKeyBytes(), tk.secret, null, null, null);
            } catch (Exception expected) {
                replayRejected = true;
            }
            check(replayRejected, "consumed pairing secret replay must be rejected");

            // 4) 已配对控制端不带配对密钥直接重连成功
            Socket s2 = new Socket("127.0.0.1", port);
            RemoteTransport.HandshakeResult hr2 = RemoteTransport.handshakeAsClient(
                    new RemoteTransport.TcpChannel(s2),
                    cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                    hid.deviceId, hid.publicKeyBytes(), null, null, null, null);
            check(hr2.session.ping(2000) > 0, "paired client reconnect without pairSecret");
            hr2.session.close();

            // 5) 吊销后立即拒绝重连
            hostStore.revokeClient(cid.deviceId);
            boolean revokedRejected = false;
            try {
                Socket s3 = new Socket("127.0.0.1", port);
                RemoteTransport.handshakeAsClient(
                        new RemoteTransport.TcpChannel(s3),
                        cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                        hid.deviceId, hid.publicKeyBytes(), null, null, null, null);
            } catch (Exception expected) {
                revokedRejected = true;
            }
            check(revokedRejected, "revoked client must be rejected");
        }
    }

    private static void testUdpReliableChannel() throws Exception {
        DatagramSocket a = new DatagramSocket(0, InetAddress.getByName("127.0.0.1"));
        DatagramSocket b = new DatagramSocket(0, InetAddress.getByName("127.0.0.1"));
        RemoteTransport.UdpReliableChannel chA = new RemoteTransport.UdpReliableChannel(
                a, new InetSocketAddress("127.0.0.1", b.getLocalPort()), true);
        RemoteTransport.UdpReliableChannel chB = new RemoteTransport.UdpReliableChannel(
                b, new InetSocketAddress("127.0.0.1", a.getLocalPort()), true);
        try {
            chA.sendPunchBurst(2, 10);
            chB.sendPunchBurst(2, 10);
            byte[] bigMsg = new byte[9000]; // 超过 MTU，验证分片重组 + ACK
            for (int i = 0; i < bigMsg.length; i++) bigMsg[i] = (byte) (i & 0xFF);
            chA.writePacket(bigMsg);
            byte[] got = chB.readPacket();
            check(Arrays.equals(bigMsg, got), "UDP reliable multi-fragment reassembly");
        } finally {
            chA.close();
            chB.close();
        }
    }

    /** 端到端验证零自建服务器加密公共中继通道（在本地环回 RFC 6455 模拟中继上跑完真实 ECDH/ECDSA 握手与加密 RPC）。 */
    private static void testNostrRelayChannelEndToEnd() throws Exception {
        final java.util.List<Socket> clients = Collections.synchronizedList(new java.util.ArrayList<Socket>());
        try (ServerSocket wsSrv = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))) {
            final int port = wsSrv.getLocalPort();
            Thread relayLoop = new Thread(() -> {
                while (!wsSrv.isClosed()) {
                    try {
                        final Socket s = wsSrv.accept();
                        Thread conn = new Thread(() -> handleMockWsClient(s, clients));
                        conn.setDaemon(true);
                        conn.start();
                    } catch (Throwable ignored) {
                        break;
                    }
                }
            });
            relayLoop.setDaemon(true);
            relayLoop.start();

            File hostDir = Files.createTempDirectory("whale-relay-host-").toFile();
            File ctrlDir = Files.createTempDirectory("whale-relay-ctrl-").toFile();
            final RemoteStore hostStore = new RemoteStore(hostDir, "RelayHost");
            final RemoteStore ctrlStore = new RemoteStore(ctrlDir, "RelayCtrl");
            final RemoteStore.PairingTicket tk = hostStore.issuePairingTicket();
            java.util.List<String> mockRelays = Collections.singletonList("ws://127.0.0.1:" + port + "/");

            final NostrRelayChannel hostCh = new NostrRelayChannel(mockRelays, "sid001", "h", tk.secret);
            final NostrRelayChannel ctrlCh = new NostrRelayChannel(mockRelays, "sid001", "c", tk.secret);
            try {
                check(hostCh.awaitReady(3000), "host relay channel subscribed");
                check(ctrlCh.awaitReady(3000), "ctrl relay channel subscribed");

                final AtomicReference<Throwable> srvErr = new AtomicReference<Throwable>();
                Thread srvHs = new Thread(() -> {
                    try {
                        RemoteStore.LocalIdentity hid = hostStore.identity();
                        RemoteTransport.handshakeAsServer(
                                hostCh, hid.deviceId, hid.deviceName, hid.privateKey(), hid.publicKeyBytes(),
                                (cid, cname, cpub, tr, sig, hmac) -> hostStore.authenticateClient(
                                        cid, cname, cpub, tr, hmac, System.currentTimeMillis()),
                                (method, params, sess) -> "{\"via\":\"nostr-relay\",\"m\":\"" + method + "\"}",
                                null, null);
                    } catch (Throwable t) {
                        srvErr.set(t);
                    }
                });
                srvHs.setDaemon(true);
                srvHs.start();

                RemoteStore.LocalIdentity cid = ctrlStore.identity();
                RemoteStore.LocalIdentity hid = hostStore.identity();
                RemoteTransport.HandshakeResult hr = RemoteTransport.handshakeAsClient(
                        ctrlCh, cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                        hid.deviceId, hid.publicKeyBytes(), tk.secret, null, null, null);
                check(srvErr.get() == null, "relay server handshake no error");
                check("full".equals(hr.permission), "relay channel permission=full");
                String resp = hr.session.callRpc("system.snapshot", "{}", 5000);
                check(resp.contains("nostr-relay") && resp.contains("system.snapshot"), "relay channel encrypted RPC roundtrip");
                hr.session.close();
            } finally {
                hostCh.close();
                ctrlCh.close();
                synchronized (clients) {
                    for (Socket c : clients) { try { c.close(); } catch (Throwable ignored) {} }
                }
            }
        }
    }

    private static void handleMockWsClient(Socket s, java.util.List<Socket> all) {
        try {
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();
            StringBuilder hdr = new StringBuilder();
            int prev = 0;
            while (true) {
                int b = in.read();
                if (b < 0) return;
                hdr.append((char) b);
                int len = hdr.length();
                if (len >= 4 && hdr.charAt(len - 4) == '\r' && hdr.charAt(len - 3) == '\n'
                        && hdr.charAt(len - 2) == '\r' && hdr.charAt(len - 1) == '\n') break;
                prev = b;
            }
            String resp = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: dummy\r\n\r\n";
            out.write(resp.getBytes(StandardCharsets.UTF_8));
            out.flush();
            all.add(s);
            while (true) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;
                int op = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7F;
                if (len == 126) len = ((in.read() & 0xFF) << 8) | (in.read() & 0xFF);
                else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | (in.read() & 0xFF);
                }
                byte[] mask = new byte[4];
                if (masked) readAllBytes(in, mask);
                byte[] body = new byte[(int) len];
                readAllBytes(in, body);
                if (masked) for (int i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
                if (op == 0x8) break;
                if (op != 0x1) continue;
                String msg = new String(body, StandardCharsets.UTF_8);
                if (msg.startsWith("[\"EVENT\",")) {
                    String evJson = msg.substring("[\"EVENT\",".length(), msg.length() - 1);
                    String fanout = "[\"EVENT\",\"sub\"," + evJson + "]";
                    byte[] fb = fanout.getBytes(StandardCharsets.UTF_8);
                    ByteArrayOutputStream frame = new ByteArrayOutputStream();
                    frame.write(0x81);
                    if (fb.length < 126) frame.write(fb.length);
                    else { frame.write(126); frame.write((fb.length >>> 8) & 0xFF); frame.write(fb.length & 0xFF); }
                    frame.write(fb);
                    byte[] rawFrame = frame.toByteArray();
                    synchronized (all) {
                        for (Socket peer : all) {
                            try {
                                synchronized (peer) {
                                    peer.getOutputStream().write(rawFrame);
                                    peer.getOutputStream().flush();
                                }
                            } catch (Throwable ignored) {}
                        }
                    }
                }
            }
        } catch (Throwable ignored) {
        } finally {
            all.remove(s);
            try { s.close(); } catch (Throwable ignored) {}
        }
    }

    private static void readAllBytes(InputStream in, byte[] dst) throws Exception {
        int pos = 0;
        while (pos < dst.length) {
            int n = in.read(dst, pos, dst.length - pos);
            if (n < 0) throw new java.io.EOFException();
            pos += n;
        }
    }

    private static void testBotRegistryRemoteProjectionIsolation() throws Exception {
        File localDir = Files.createTempDirectory("whale-local-bots-").toFile();
        BotRegistry.init(localDir);
        check(BotRegistry.list().isEmpty(), "fresh local registry empty");

        // 切入远端模式并投影远端快照：绝不能写入本机 bots.json！
        final AtomicReference<String> pushed = new AtomicReference<String>();
        BotRegistry.setRemotePersistHook(json -> {
            pushed.set(json);
            return true;
        });
        BotRegistry.enterRemoteMode("PEER-123");
        String remoteSnap = "{\"schemaVersion\":3,\"coreInstances\":[{\"id\":\"legacy-whale-1\",\"kind\":\"builtin\",\"version\":\"1.1.8\",\"legacy\":true,\"platforms\":[\"qq\",\"bilibili\"],\"pages\":[]}],"
                + "\"bots\":[{\"id\":\"whale-1\",\"coreInstanceId\":\"legacy-whale-1\",\"name\":\"远端主娃\",\"persona\":\"\",\"platforms\":[\"qq\"],\"activePlatforms\":[\"qq\"],\"runtimeKind\":\"builtin\",\"runtimeRef\":\"1.1.8\",\"enabled\":true}]}";
        check(BotRegistry.applyRemoteSnapshot("PEER-123", remoteSnap), "apply remote snapshot");
        check(BotRegistry.list().size() == 1 && "远端主娃".equals(BotRegistry.list().get(0).name), "remote bot visible");
        BotRegistry.Bot copy = BotRegistry.list().get(0);
        copy.name = "远端改名娃";
        check(BotRegistry.update(copy), "remote update routed through hook");
        check(pushed.get() != null && pushed.get().contains("远端改名娃"), "remote write-through hook invoked");
        check(!new File(localDir, "bots.json").exists(), "local bots.json MUST NOT be touched in remote mode");

        // 切回本机后立即恢复本机数据
        BotRegistry.exitRemoteMode();
        check(BotRegistry.list().isEmpty(), "exitRemoteMode restores local state cleanly");
    }

    /** 验证纯 Java MQTT 3.1.1 编解码（含 24KB 多字节剩余长度）及本地 Mock MQTT Broker 端到端加密握手与 RPC。 */
    private static void testMqttSignalingAndRelayChannelEndToEnd() throws Exception {
        // 1) 池配置与默认 TTL 断言
        check(NostrSignaling.DEFAULT_RELAYS.contains("mqtts://broker-cn.emqx.io:8883"),
                "default relays contain China-accessible MQTTS broker");
        check(!NostrSignaling.DEFAULT_RELAYS.contains("wss://relay.damus.io"),
                "dead 503 damus relay removed from defaults");
        check(StunClient.DEFAULT_STUN_SERVERS.get(0).startsWith("stun.chat.bilibili.com"),
                "domestic bilibili STUN prioritized first");
        check(RemoteStore.PAIR_TTL_MS == 180_000L, "pairing ticket TTL extended to 180s");

        // 2) 24KB 载荷 MQTT 编解码往返
        byte[] bigPayload = RemoteCrypto.randomBytes(24 * 1024);
        byte[] pubPkt = MqttSignaling.encodePublish("wob/v1/abc", bigPayload, 1, 77);
        MqttSignaling.Packet parsed = MqttSignaling.readPacket(new ByteArrayInputStream(pubPkt));
        MqttSignaling.PublishedMessage pm = MqttSignaling.parsePublish(parsed);
        check("wob/v1/abc".equals(pm.topic) && pm.qos == 1 && pm.packetId == 77
                && Arrays.equals(bigPayload, pm.payload), "MQTT 24KB QoS1 encode/decode round-trip");

        // 3) 本地 Mock MQTT Broker 端到端 NostrRelayChannel + ECDH 握手 + 加密 RPC
        ServerSocket broker = new ServerSocket(0, 16, InetAddress.getLoopbackAddress());
        final java.util.List<Socket> clients = java.util.Collections.synchronizedList(new java.util.ArrayList<Socket>());
        Thread accept = new Thread(() -> {
            while (!broker.isClosed()) {
                try {
                    Socket s = broker.accept();
                    clients.add(s);
                    Thread t = new Thread(() -> serveMockMqttClient(s, clients), "mock-mqtt-cli");
                    t.setDaemon(true);
                    t.start();
                } catch (Throwable ignored) {
                    break;
                }
            }
        }, "mock-mqtt-accept");
        accept.setDaemon(true);
        accept.start();

        String brokerUrl = "mqtt://127.0.0.1:" + broker.getLocalPort();
        java.util.List<String> pool = Collections.singletonList(brokerUrl);

        File dirHost = Files.createTempDirectory("whale-mqtt-host-").toFile();
        File dirCtrl = Files.createTempDirectory("whale-mqtt-ctrl-").toFile();
        RemoteStore hostStore = new RemoteStore(dirHost, "被控端MQTT");
        RemoteStore ctrlStore = new RemoteStore(dirCtrl, "控制端MQTT");
        RemoteStore.PairingTicket tk = hostStore.issuePairingTicket();
        String sid = "m" + RemoteCrypto.hex(RemoteCrypto.randomBytes(4));

        NostrRelayChannel hostCh = new NostrRelayChannel(pool, sid, "h", tk.secret);
        NostrRelayChannel ctrlCh = new NostrRelayChannel(pool, sid, "c", tk.secret);
        check(hostCh.awaitReady(3000) && ctrlCh.awaitReady(3000), "both MQTT relay channels subscribed");

        final AtomicReference<RemoteTransport.HandshakeResult> serverRes = new AtomicReference<RemoteTransport.HandshakeResult>();
        final AtomicReference<Throwable> serverErr = new AtomicReference<Throwable>();
        Thread serverThread = new Thread(() -> {
            try {
                RemoteStore.LocalIdentity hid = hostStore.identity();
                RemoteTransport.HandshakeResult hr = RemoteTransport.handshakeAsServer(
                        hostCh, hid.deviceId, hid.deviceName, hid.privateKey(), hid.publicKeyBytes(),
                        (cid, cname, cpub, transcript, sig, hmac) ->
                                hostStore.authenticateClient(cid, cname, cpub, transcript, hmac, System.currentTimeMillis()),
                        (method, params, sess) -> {
                            if ("big.gzip".equals(method)) {
                                StringBuilder sb = new StringBuilder("{\"rows\":[");
                                for (int i = 0; i < 200; i++) {
                                    if (i > 0) sb.append(',');
                                    sb.append("{\"id\":").append(i).append(",\"msg\":\"whale-onebot-gzip-payload-test\"}");
                                }
                                return sb.append("]}").toString();
                            }
                            return "{\"via\":\"mqtt-relay\",\"m\":\"" + method + "\"}";
                        },
                        null, null);
                serverRes.set(hr);
            } catch (Throwable t) {
                serverErr.set(t);
            }
        }, "mqtt-host-hs");
        serverThread.start();

        RemoteStore.LocalIdentity cid = ctrlStore.identity();
        RemoteStore.LocalIdentity hid = hostStore.identity();
        RemoteTransport.HandshakeResult cliRes = RemoteTransport.handshakeAsClient(
                ctrlCh, cid.deviceId, cid.deviceName, cid.privateKey(), cid.publicKeyBytes(),
                hid.deviceId, hid.publicKeyBytes(), tk.secret, null, null, null);
        serverThread.join(12000);
        check(serverErr.get() == null && serverRes.get() != null, "MQTT relay server handshake ok");
        check(cliRes.session.ping(4000) > 0, "MQTT relay ping ok");
        String rpc = cliRes.session.callRpc("remote.transport.probe", "{}", 5000);
        check(rpc != null && rpc.contains("mqtt-relay"), "MQTT relay encrypted RPC ok");

        // 4) 验证 GZIP 压缩大响应（>8KB JSON）+ 4 路并发流水线 RPC 无阻塞无乱序
        String big = cliRes.session.callRpc("big.gzip", "{}", 6000);
        check(big != null && big.length() > 8000 && big.contains("\"id\":199"),
                "GZIP compressed large RPC response round-trip ok (len=" + (big == null ? 0 : big.length()) + ")");
        final String[] concRes = new String[4];
        Thread[] workers = new Thread[4];
        for (int i = 0; i < 4; i++) {
            final int idx = i;
            workers[i] = new Thread(() -> {
                try {
                    concRes[idx] = cliRes.session.callRpc("pipe." + idx, "{}", 6000);
                } catch (Throwable ignored) {}
            });
            workers[i].start();
        }
        for (Thread w : workers) w.join(8000);
        for (int i = 0; i < 4; i++) {
            check(concRes[i] != null && concRes[i].contains("pipe." + i), "pipelined concurrent RPC #" + i + " ok");
        }

        cliRes.session.close();
        serverRes.get().session.close();
        broker.close();
    }

    private static void serveMockMqttClient(Socket s, java.util.List<Socket> all) {
        try {
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();
            while (!s.isClosed()) {
                MqttSignaling.Packet p = MqttSignaling.readPacket(in);
                if (p == null) break;
                if (p.type == MqttSignaling.PKT_CONNECT) {
                    synchronized (s) {
                        out.write(new byte[]{0x20, 0x02, 0x00, 0x00}); // CONNACK ok
                        out.flush();
                    }
                } else if (p.type == MqttSignaling.PKT_SUBSCRIBE && p.body.length >= 2) {
                    synchronized (s) {
                        out.write(new byte[]{(byte) 0x90, 0x03, p.body[0], p.body[1], 0x01}); // SUBACK QoS1
                        out.flush();
                    }
                } else if (p.type == MqttSignaling.PKT_PINGREQ) {
                    synchronized (s) {
                        out.write(new byte[]{(byte) 0xD0, 0x00}); // PINGRESP
                        out.flush();
                    }
                } else if (p.type == MqttSignaling.PKT_PUBLISH) {
                    MqttSignaling.PublishedMessage pm = MqttSignaling.parsePublish(p);
                    if (pm.qos == 1) {
                        synchronized (s) {
                            out.write(MqttSignaling.encodePubAck(pm.packetId));
                            out.flush();
                        }
                    }
                    byte[] fwd = MqttSignaling.encodePublish(pm.topic, pm.payload, 0, 0);
                    synchronized (all) {
                        for (Socket peer : all) {
                            try {
                                synchronized (peer) {
                                    peer.getOutputStream().write(fwd);
                                    peer.getOutputStream().flush();
                                }
                            } catch (Throwable ignored) {}
                        }
                    }
                } else if (p.type == MqttSignaling.PKT_DISCONNECT) {
                    break;
                }
            }
        } catch (Throwable ignored) {
        } finally {
            all.remove(s);
            try { s.close(); } catch (Throwable ignored) {}
        }
    }
}

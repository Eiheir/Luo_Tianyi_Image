import 'dart:typed_data';

import 'package:image/image.dart' as img;

/// 9×8 灰度差分哈希，返回两个 32 位半区 [hi, lo]。
/// 与桌面端/旧版安卓查重使用的 dHash 保持一致。
List<int> dhashOfImage(img.Image image) {
  final small = img.copyResize(
    image,
    width: 9,
    height: 8,
    interpolation: img.Interpolation.average,
  );
  var hi = 0;
  var lo = 0;
  var bit = 0;
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      final a = small.getPixel(x, y).luminance;
      final b = small.getPixel(x + 1, y).luminance;
      final one = a > b ? 1 : 0;
      if (bit < 32) {
        hi = (hi << 1) | one;
      } else {
        lo = (lo << 1) | one;
      }
      bit++;
    }
  }
  return [hi & 0xFFFFFFFF, lo & 0xFFFFFFFF];
}

List<int> dhashOfBytes(Uint8List bytes) {
  final image = img.decodeImage(bytes);
  if (image == null) return const [0, 0];
  return dhashOfImage(image);
}

int popCount32(int v) {
  var x = v & 0xFFFFFFFF;
  x = x - ((x >> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >> 2) & 0x33333333);
  x = (x + (x >> 4)) & 0x0F0F0F0F;
  return (x * 0x01010101) & 0xFFFFFFFF;
}

int dhashDistance(List<int> a, List<int> b) =>
    popCount32(a[0] ^ b[0]) + popCount32(a[1] ^ b[1]);

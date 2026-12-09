import 'package:flutter_test/flutter_test.dart';
import 'package:lty_manager/data/url_import.dart';

void main() {
  test('从整段文本提取链接并去掉尾部标点', () {
    const text = '看这张 https://a.com/x.jpg，还有(https://b.com/y.webp)。'
        '重复 https://a.com/x.jpg 和 “https://c.com/z.png”';
    expect(extractUrls(text), [
      'https://a.com/x.jpg',
      'https://b.com/y.webp',
      'https://c.com/z.png',
    ]);
  });

  test('忽略非 http(s) 文本', () {
    expect(extractUrls('ftp://a.com/x.jpg 和 a.com/y.jpg'), isEmpty);
  });

  test('空文本返回空列表', () {
    expect(extractUrls(''), isEmpty);
  });
}

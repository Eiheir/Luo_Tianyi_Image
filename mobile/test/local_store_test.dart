import 'package:flutter_test/flutter_test.dart';
import 'package:lty_manager/data/favorites_store.dart';
import 'package:lty_manager/data/fingerprint_store.dart';
import 'package:lty_manager/data/recent_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('收藏按 hash 持久化', () async {
    final store = FavoritesStore();
    await store.save({'abcd1234', 'ef567890'});
    final loaded = await FavoritesStore().load();
    expect(loaded, {'abcd1234', 'ef567890'});
  });

  test('最近浏览保留顺序并去重', () async {
    final store = RecentStore();
    final now = DateTime.now();
    await store.save([
      RecentEntry(key: 'a', rel: 'dir/a.jpg', viewedAt: now),
      RecentEntry(key: 'b', rel: 'dir/b.jpg', viewedAt: now),
    ]);
    final loaded = await RecentStore().load();
    expect(loaded.length, 2);
    expect(loaded.first.key, 'a');
  });

  test('指纹库写入后可被新实例读回', () async {
    final store = FingerprintStore();
    await store.put('abcd1234', [1, 2], 'dir/a.jpg');
    final loaded = await FingerprintStore().get('abcd1234');
    expect(loaded, isNotNull);
    expect(loaded!.dhash, [1, 2]);
    expect(loaded.rel, 'dir/a.jpg');
    expect(await FingerprintStore().count(), 1);
  });

  test('pending hash 不写入指纹库', () async {
    final store = FingerprintStore();
    await store.put('pending-cdn', [1, 2], 'dir/a.jpg');
    expect(await store.count(), 0);
  });
}

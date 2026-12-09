import 'package:flutter_test/flutter_test.dart';
import 'package:lty_manager/data/arrange_service.dart';
import 'package:lty_manager/data/github_api.dart';

const _root = 'LTYpicture';
const _dir = 'wallpapers&illustration/heng';

GitTreeEntry _blob(String path) => GitTreeEntry(
      path: path,
      mode: '100644',
      type: 'blob',
      sha: 'sha:$path',
      size: 100,
    );

Map<String, GitTreeEntry> _tree(List<String> names) => {
      for (final name in names) '$_root/$_dir/$name': _blob('$_root/$_dir/$name'),
    };

void main() {
  group('renumber', () {
    test('填末尾空位：{1,3,5,9} -> 9→2, 5→4', () {
      final plan = computeRenumberPlan(
        dirRel: _dir,
        byPath: _tree(['0001.jpg', '0003.jpg', '0005.jpg', '0009.jpg']),
        imageRoot: _root,
      );
      expect(plan.total, 4);
      expect(plan.alreadyInPlace, 2);
      expect(plan.renumbered, 2);
      expect(plan.unchanged, 2);
      expect(plan.mapping['$_dir/0009.jpg'], '$_dir/0002.jpg');
      expect(plan.mapping['$_dir/0005.jpg'], '$_dir/0004.jpg');
      expect(plan.mapping.containsKey('$_dir/0001.jpg'), isFalse);
      expect(plan.mapping.containsKey('$_dir/0003.jpg'), isFalse);
    });

    test('重复编号只留一个，其余补空位', () {
      final plan = computeRenumberPlan(
        dirRel: _dir,
        byPath: _tree(['0001.png', '0003.jpg', '0001.jpg']),
        imageRoot: _root,
      );
      expect(plan.total, 3);
      expect(plan.alreadyInPlace, 2);
      expect(plan.mapping['$_dir/0001.png'], '$_dir/0002.png');
    });

    test('目标名被目录/非图片文件占用时中止', () {
      final tree = _tree(['0001.jpg', '0003.jpg']);
      tree['$_root/$_dir/0002.jpg'] = const GitTreeEntry(
        path: 'LTYpicture/wallpapers&illustration/heng/0002.jpg',
        mode: '040000',
        type: 'tree',
        sha: 'tree-sha',
        size: 0,
      );
      expect(
        () => computeRenumberPlan(
          dirRel: _dir,
          byPath: tree,
          imageRoot: _root,
        ),
        throwsA(isA<ArrangeException>()),
      );
    });

    test('空目录不产生改动', () {
      final plan = computeRenumberPlan(
        dirRel: _dir,
        byPath: const {},
        imageRoot: _root,
      );
      expect(plan.total, 0);
      expect(plan.hasChanges, isFalse);
    });
  });

  group('reorder', () {
    test('反转两张：0001 <-> 0002', () {
      final plan = computeReorderPlan(
        dirRel: _dir,
        orderedNames: ['0002.jpg', '0001.jpg'],
        byPath: _tree(['0001.jpg', '0002.jpg']),
        imageRoot: _root,
      );
      expect(plan.mapping['$_dir/0001.jpg'], '$_dir/0002.jpg');
      expect(plan.mapping['$_dir/0002.jpg'], '$_dir/0001.jpg');
    });

    test('保留空洞：1,3,5 反转后分别落到 1,3,5', () {
      final plan = computeReorderPlan(
        dirRel: _dir,
        orderedNames: ['0005.jpg', '0001.jpg', '0003.jpg'],
        byPath: _tree(['0001.jpg', '0003.jpg', '0005.jpg']),
        imageRoot: _root,
      );
      expect(plan.mapping['$_dir/0005.jpg'], '$_dir/0001.jpg');
      expect(plan.mapping['$_dir/0001.jpg'], '$_dir/0003.jpg');
      expect(plan.mapping['$_dir/0003.jpg'], '$_dir/0005.jpg');
    });

    test('顺序未变不产生改动', () {
      final plan = computeReorderPlan(
        dirRel: _dir,
        orderedNames: ['0001.jpg', '0003.jpg'],
        byPath: _tree(['0001.jpg', '0003.jpg']),
        imageRoot: _root,
      );
      expect(plan.hasChanges, isFalse);
      expect(plan.total, 2);
    });

    test('重复编号拒绝排序', () {
      expect(
        () => computeReorderPlan(
          dirRel: _dir,
          orderedNames: ['0001.jpg', '0001.png'],
          byPath: _tree(['0001.jpg', '0001.png']),
          imageRoot: _root,
        ),
        throwsA(isA<ArrangeException>()),
      );
    });

    test('排序列表不完整时拒绝', () {
      expect(
        () => computeReorderPlan(
          dirRel: _dir,
          orderedNames: ['0001.jpg'],
          byPath: _tree(['0001.jpg', '0002.jpg']),
          imageRoot: _root,
        ),
        throwsA(isA<ArrangeException>()),
      );
    });
  });
}

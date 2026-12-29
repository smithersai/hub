"""Exercise the performance gate without measuring wall clock time."""

import unittest
from grove import OPERATIONS, POLLS, check_baseline, compare, summarize


class Gate(unittest.TestCase):
    def test_nearest_rank_and_outlier(self):
        summary = summarize([1000.0] + list(range(1, 20)))
        self.assertEqual(summary["median"], 10.5)
        self.assertEqual(summary["p95"], 19)
        self.assertEqual(summary["max"], 1000)

    def test_median_relative_absolute_and_noise_floors(self):
        fast = [1.0] * 40
        slow = [100.0] * 40
        self.assertFalse(compare(fast, [1.2] * 40)["regressed"])
        self.assertFalse(compare(slow, [109.0] * 40)["regressed"])
        self.assertFalse(compare(slow, [100.0] * 39 + [5000.0])["regressed"])
        self.assertFalse(compare(slow, [75.0, 160.0] * 20)["regressed"])
        self.assertTrue(compare(slow, [115.0] * 40)["regressed"])

    def test_incompatible_or_truncated_data_is_an_error(self):
        config = dict(benchmark="test", config=dict(build="Debug", rounds=5),
                      fixture="fixture", machine="machine")
        samples = {op: [1.0] * (5 * POLLS if op == "http_poll" else 5) for op in OPERATIONS}
        old = dict(config, samples=samples)
        check_baseline(old, config)
        for key in config:
            with self.subTest(key=key), self.assertRaises(ValueError):
                check_baseline({**old, key: None}, config)
        for bad in ([1.0], [True] * 5, [float("nan")] * 5, [0] * 5):
            samples["http_edit"] = bad
            with self.assertRaises(ValueError):
                check_baseline(old, config)


if __name__ == "__main__":
    unittest.main()

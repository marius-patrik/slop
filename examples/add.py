def add(a: int, b: int) -> int:
    return a + b


def clamp(value: int, lo: int, hi: int) -> int:
    if value < lo:
        return lo
    else:
        if value > hi:
            return hi
    return value


def sum_to(n: int) -> int:
    total = 0
    for i in range(1, n + 1):
        total += i
    return total


print(add(2, 3))
